import { getApiBaseUrl, getApiBaseUrls, getEnvAccessToken, getEnvDevEmail } from "@/config/env";
import { isSuspendedAccountMessage } from "@/utils/account-status";
import { isHealthHttpStatusReachable } from "@/utils/network-state";

export class ApiError extends Error {
  readonly status: number;
  readonly isNetworkError: boolean;
  readonly code?: string;

  constructor(
    message: string,
    opts: { status?: number; isNetworkError?: boolean; code?: string } = {},
  ) {
    super(message);
    this.name = "ApiError";
    this.status = opts.status ?? 0;
    this.isNetworkError = opts.isNetworkError ?? false;
    this.code = opts.code;
  }
}

let inMemoryAccessToken: string | null = getEnvAccessToken();

type UnauthorizedHandler = (status: number, message: string) => void;
let onUnauthorizedCallback: UnauthorizedHandler | null = null;

export function setAccessToken(token: string | null): void {
  inMemoryAccessToken = token;
}

export function getAccessToken(): string | null {
  return inMemoryAccessToken;
}

export function registerUnauthorizedHandler(handler: UnauthorizedHandler | null): void {
  onUnauthorizedCallback = handler;
}

export function notifyUnauthorized(status: number, message: string): void {
  if (status === 401 && onUnauthorizedCallback) {
    onUnauthorizedCallback(status, message);
  }
}

type SuspendedAccountHandler = () => void;
let onSuspendedAccountCallback: SuspendedAccountHandler | null = null;

/**
 * Registers the handler called when the API answers `403 Account suspended` (#134) — the app
 * signs the user out, clears offline data and shows an explanation on the sign-in screen.
 */
export function registerSuspendedAccountHandler(handler: SuspendedAccountHandler | null): void {
  onSuspendedAccountCallback = handler;
}

type TokenRefresher = () => Promise<boolean>;
let tokenRefresher: TokenRefresher | null = null;
let refreshInFlight: Promise<boolean> | null = null;

/**
 * Registers the function that exchanges the stored refresh token for a new access token (#132).
 * Called once by the auth service; `apiRequest` uses it to retry a request that got a 401.
 */
export function registerTokenRefresher(refresher: TokenRefresher | null): void {
  tokenRefresher = refresher;
}

/** Single-flight refresh so concurrent 401s trigger only one `/auth/refresh` call. */
function refreshAccessTokenOnce(): Promise<boolean> {
  if (!tokenRefresher) return Promise.resolve(false);
  if (!refreshInFlight) {
    refreshInFlight = tokenRefresher()
      .catch(() => false)
      .finally(() => {
        refreshInFlight = null;
      });
  }
  return refreshInFlight;
}

/** Auth routes that must never trigger a token refresh on 401 (prevents loops). */
const NO_REFRESH_PATHS = new Set([
  "/auth/refresh",
  "/auth/google",
  "/auth/dev/token",
  "/auth/admin/login",
  "/auth/password/setup",
]);

const REQUEST_TIMEOUT_MS = 12_000;

/**
 * Reports what every request learns about reachability (#290): any HTTP response means the API is
 * reachable, a network error or timeout means it may not be. The network provider turns this into the
 * app-wide online/offline state. Stream requests (answer streaming) must report here too.
 */
export interface NetworkObserver {
  onReachable: () => void;
  onNetworkError: () => void;
}
let networkObserver: NetworkObserver | null = null;

export function registerNetworkObserver(observer: NetworkObserver | null): void {
  networkObserver = observer;
}

function reportReachable(): void {
  networkObserver?.onReachable();
}

function reportNetworkError(): void {
  networkObserver?.onNetworkError();
}

const PROBE_TIMEOUT_MS = 4_000;

/**
 * One `GET /health` check against every candidate base URL (#290). An HTTP answer from the API
 * counts as reachable; proxy gateway errors (502/503/504) are treated as unreachable.
 * It does not report to the network observer: the caller owns the result, so a failed probe never
 * triggers another probe.
 */
export async function probeApiReachable(signal?: AbortSignal): Promise<boolean> {
  for (const baseUrl of candidateBaseUrls()) {
    if (signal?.aborted) return false;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const res = await fetch(`${baseUrl}/health`, { method: "GET", signal: controller.signal });
      if (!isHealthHttpStatusReachable(res.status)) continue;
      preferredBaseUrl = baseUrl;
      return true;
    } catch {
      // Try the next candidate.
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", onAbort);
    }
  }
  return false;
}

/**
 * Last API base URL that answered (#132). Preferred on the next request so an APK built with
 * several candidate URLs (primary + `EXPO_PUBLIC_API_URL_ALT` for another Wi-Fi) switches
 * networks without a rebuild.
 */
let preferredBaseUrl: string | null = null;

function candidateBaseUrls(): string[] {
  const all = getApiBaseUrls();
  if (preferredBaseUrl && all.includes(preferredBaseUrl)) {
    return [preferredBaseUrl, ...all.filter((baseUrl) => baseUrl !== preferredBaseUrl)];
  }
  return all;
}

type AttemptResult<T> =
  | { ok: true; data: T }
  | { ok: false; retryable: boolean; error: ApiError };

async function attemptRequest<T>(
  baseUrl: string,
  normalizedPath: string,
  init: RequestInit,
): Promise<AttemptResult<T>> {
  const url = `${baseUrl}${normalizedPath}`;

  const controller = new AbortController();
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, REQUEST_TIMEOUT_MS);

  const externalSignal = init.signal;
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  // Headers are rebuilt for each attempt so a refreshed access token is picked up.
  const send = (): Promise<Response> => {
    const headers = new Headers(init.headers);
    if (!headers.has("Content-Type") && init.body && !(init.body instanceof FormData)) {
      headers.set("Content-Type", "application/json");
    }
    if (inMemoryAccessToken && !headers.has("Authorization")) {
      headers.set("Authorization", `Bearer ${inMemoryAccessToken}`);
    }
    return fetch(url, { ...init, headers, signal: controller.signal });
  };

  try {
    let response: Response;
    try {
      response = await send();
    } catch (err) {
      if (externalSignal?.aborted && !timedOut) {
        return {
          ok: false,
          retryable: false,
          error: new ApiError("The request was cancelled.", {
            isNetworkError: false,
            code: "ABORTED",
          }),
        };
      }
      const isTimeout = timedOut || (err instanceof Error && err.name === "AbortError");
      reportNetworkError();
      return {
        ok: false,
        retryable: true,
        error: isTimeout
          ? new ApiError(
              "The request timed out. Check that the Orvia API is running and reachable.",
              { isNetworkError: true, code: "TIMEOUT" },
            )
          : new ApiError(`Could not reach the Orvia server at ${baseUrl}.`, {
              isNetworkError: true,
              code: "NETWORK_ERROR",
            }),
      };
    }

    // A real HTTP response means this host is the Orvia API — remember it for the next requests.
    preferredBaseUrl = baseUrl;
    reportReachable();

    // Access token expired or revoked? Refresh once, then replay the request once (#132).
    if (response.status === 401 && tokenRefresher && !NO_REFRESH_PATHS.has(normalizedPath)) {
      const refreshed = await refreshAccessTokenOnce();
      if (refreshed) {
        try {
          response = await send();
        } catch {
          reportNetworkError();
          return {
            ok: false,
            retryable: false,
            error: new ApiError(`Could not reach the Orvia server at ${baseUrl}.`, {
              isNetworkError: true,
              code: "NETWORK_ERROR",
            }),
          };
        }
      }
    }

    const text = await response.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { message: text };
      }
    }

    if (!response.ok) {
      const msg =
        (parsed as { message?: string | string[] })?.message ??
        `Request failed with status ${response.status}`;
      const normalizedMsg = Array.isArray(msg) ? msg.join(", ") : msg;
      const code = (parsed as { code?: string })?.code;

      if (response.status === 401 && onUnauthorizedCallback) {
        onUnauthorizedCallback(response.status, normalizedMsg);
      }
      if (
        response.status === 403 &&
        onSuspendedAccountCallback &&
        isSuspendedAccountMessage(normalizedMsg)
      ) {
        onSuspendedAccountCallback();
      }

      return {
        ok: false,
        retryable: false,
        error: new ApiError(normalizedMsg, { status: response.status, code }),
      };
    }

    return { ok: true, data: parsed as T };
  } finally {
    clearTimeout(timeout);
    externalSignal?.removeEventListener("abort", onExternalAbort);
  }
}

export interface UploadProgress {
  loaded: number;
  total: number;
}

export interface ApiUploadOptions {
  onProgress?: (progress: UploadProgress) => void;
  signal?: AbortSignal;
}

const UPLOAD_TIMEOUT_MS = 10 * 60_000;

function extractErrorMessage(parsed: unknown, status: number): string {
  const msg = (parsed as { message?: string | string[] } | null)?.message;
  if (Array.isArray(msg)) return msg.join(", ");
  return msg ?? `Request failed with status ${status}`;
}

/** One XMLHttpRequest attempt; resolves with status/body so `apiUpload` can retry on 401. */
function sendUpload(
  baseUrl: string,
  normalizedPath: string,
  body: FormData,
  { onProgress, signal }: ApiUploadOptions,
): Promise<{ status: number; parsed: unknown }> {
  const url = `${baseUrl}${normalizedPath}`;

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ApiError("The upload was cancelled.", { code: "ABORTED" }));
      return;
    }

    const xhr = new XMLHttpRequest();
    xhr.open("POST", url);
    xhr.timeout = UPLOAD_TIMEOUT_MS;
    xhr.setRequestHeader("Accept", "application/json");
    if (inMemoryAccessToken) {
      xhr.setRequestHeader("Authorization", `Bearer ${inMemoryAccessToken}`);
    }

    const onAbort = () => xhr.abort();
    signal?.addEventListener("abort", onAbort);
    const cleanup = () => signal?.removeEventListener("abort", onAbort);

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) {
        onProgress?.({ loaded: event.loaded, total: event.total });
      }
    };

    xhr.onload = () => {
      cleanup();
      if (xhr.status === 0) {
        reject(
          new ApiError(`Could not reach the Orvia server at ${baseUrl}.`, {
            isNetworkError: true,
            code: "NETWORK_ERROR",
          }),
        );
        return;
      }
      let parsed: unknown = null;
      const text = xhr.responseText;
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = { message: text };
        }
      }
      resolve({ status: xhr.status, parsed });
    };
    xhr.onerror = () => {
      cleanup();
      reject(
        new ApiError(`Could not reach the Orvia server at ${baseUrl}.`, {
          isNetworkError: true,
          code: "NETWORK_ERROR",
        }),
      );
    };
    xhr.ontimeout = () => {
      cleanup();
      reject(
        new ApiError("The upload timed out.", { isNetworkError: true, code: "TIMEOUT" }),
      );
    };
    xhr.onabort = () => {
      cleanup();
      reject(new ApiError("The upload was cancelled.", { code: "ABORTED" }));
    };

    xhr.send(body);
  });
}

/** Base URL currently in use (the one that last answered, or the primary). */
export function getCurrentBaseUrl(): string {
  return candidateBaseUrls()[0] ?? getApiBaseUrl();
}

export async function apiRequest<T>(
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const candidates = candidateBaseUrls();
  let lastError: ApiError | null = null;

  // Try the primary API URL, then the alternates when the host is unreachable (#132).
  for (let index = 0; index < candidates.length; index++) {
    const result = await attemptRequest<T>(candidates[index], normalizedPath, init);
    if (result.ok) return result.data;
    if (!result.retryable || index === candidates.length - 1) throw result.error;
    lastError = result.error;
  }

  throw (
    lastError ??
    new ApiError("Could not reach the Orvia server.", {
      isNetworkError: true,
      code: "NETWORK_ERROR",
    })
  );
}

/**
 * Sends a multipart body with upload progress. `fetch` cannot report upload
 * progress, so this uses XMLHttpRequest, which behaves the same in React
 * Native and in the browser. It has its own (long) timeout instead of the
 * short JSON request timeout, and mirrors `apiRequest`: Bearer token, one
 * silent token refresh + replay on 401, the unauthorized handler and the
 * suspended-account handler.
 */
export async function apiUpload<T>(
  path: string,
  body: FormData,
  options: ApiUploadOptions = {},
): Promise<T> {
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const candidates = candidateBaseUrls();
  let lastError: ApiError | null = null;
  let respondedBaseUrl: string | null = null;
  let result: { status: number; parsed: unknown } | null = null;

  for (let index = 0; index < candidates.length; index++) {
    const baseUrl = candidates[index];
    try {
      result = await sendUpload(baseUrl, normalizedPath, body, options);
      preferredBaseUrl = baseUrl;
      respondedBaseUrl = baseUrl;
      reportReachable();
      break;
    } catch (err) {
      if (err instanceof ApiError && err.isNetworkError) reportNetworkError();
      if (
        !(err instanceof ApiError) ||
        !err.isNetworkError ||
        options.signal?.aborted ||
        index === candidates.length - 1
      ) {
        throw err;
      }
      lastError = err;
    }
  }

  if (!result || !respondedBaseUrl) {
    throw (
      lastError ??
      new ApiError("Could not reach the Orvia server.", {
        isNetworkError: true,
        code: "NETWORK_ERROR",
      })
    );
  }

  if (result.status === 401 && tokenRefresher && !NO_REFRESH_PATHS.has(normalizedPath)) {
    if (await refreshAccessTokenOnce()) {
      result = await sendUpload(respondedBaseUrl, normalizedPath, body, options);
    }
  }

  const { status, parsed } = result;
  if (status >= 200 && status < 300) return parsed as T;

  const message = extractErrorMessage(parsed, status);
  if (status === 401 && onUnauthorizedCallback) {
    onUnauthorizedCallback(status, message);
  }
  if (status === 403 && onSuspendedAccountCallback && isSuspendedAccountMessage(message)) {
    onSuspendedAccountCallback();
  }
  throw new ApiError(message, { status, code: (parsed as { code?: string } | null)?.code });
}

export interface ApiHealthResponse {
  status: string;
  database?: string;
}

export const apiClient = {
  getBaseUrl: getCurrentBaseUrl,
  get: <T>(path: string, init?: RequestInit) =>
    apiRequest<T>(path, { ...init, method: "GET" }),
  post: <T>(path: string, body?: unknown, init?: RequestInit) =>
    apiRequest<T>(path, {
      ...init,
      method: "POST",
      body: body !== undefined ? JSON.stringify(body) : init?.body,
    }),
  patch: <T>(path: string, body?: unknown, init?: RequestInit) =>
    apiRequest<T>(path, {
      ...init,
      method: "PATCH",
      body: body !== undefined ? JSON.stringify(body) : init?.body,
    }),
  put: <T>(path: string, body?: unknown, init?: RequestInit) =>
    apiRequest<T>(path, {
      ...init,
      method: "PUT",
      body: body !== undefined ? JSON.stringify(body) : init?.body,
    }),
  delete: <T>(path: string, init?: RequestInit) =>
    apiRequest<T>(path, { ...init, method: "DELETE" }),
  upload: apiUpload,
  getHealth: () => apiRequest<ApiHealthResponse>("/health", { method: "GET" }),
};

let devSessionInFlight: Promise<boolean> | null = null;

// Dev sign-in only: the API can be slow right after a restart or a long bundle, and a single failed
// call used to leave the web app stuck on the login screen.
// Retries after the first call, waiting 1 s, 2 s then 4 s.
const DEV_TOKEN_BACKOFF_MS = [1000, 2000, 4000];

/**
 * Concurrent callers (e.g. React StrictMode double effects) share one
 * `/auth/dev/token` request instead of each creating a session.
 */
export function ensureDevSessionIfConfigured(): Promise<boolean> {
  if (inMemoryAccessToken) return Promise.resolve(true);
  if (devSessionInFlight) return devSessionInFlight;

  const devEmail = getEnvDevEmail();
  if (!devEmail) return Promise.resolve(false);

  devSessionInFlight = (async () => {
    for (let attempt = 0; attempt <= DEV_TOKEN_BACKOFF_MS.length; attempt++) {
      try {
        const res = await apiClient.post<{ accessToken?: string }>("/auth/dev/token", {
          email: devEmail,
        });
        if (res?.accessToken) {
          setAccessToken(res.accessToken);
          return true;
        }
        return false;
      } catch (err) {
        // Dev tools disabled / unknown user (4xx): retrying cannot help. A slow or restarting API can.
        const retryable = err instanceof ApiError && (err.isNetworkError || err.status >= 500);
        if (!retryable || attempt === DEV_TOKEN_BACKOFF_MS.length) return false;
        await new Promise((resolve) => setTimeout(resolve, DEV_TOKEN_BACKOFF_MS[attempt]));
      }
    }
    return false;
  })().finally(() => {
    devSessionInFlight = null;
  });

  return devSessionInFlight;
}
