import { getApiBaseUrl, getApiBaseUrls, getEnvAccessToken, getEnvDevEmail } from "@/config/env";
import { isSuspendedAccountMessage } from "@/utils/account-status";
import { isHealthHttpStatusReachable } from "@/utils/network-state";
import { getRequestLocale } from "@/utils/request-locale";
import { shouldNotifyUnauthorized, type TokenRefreshResult } from "@/utils/session-restore";
import { createSseParser, type SseEvent } from "@/utils/sse-parser";
import { fetch as expoFetch } from "expo/fetch";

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

type TokenRefresher = () => Promise<boolean | TokenRefreshResult>;
let tokenRefresher: TokenRefresher | null = null;
let refreshInFlight: Promise<TokenRefreshResult> | null = null;

/**
 * Registers the function that exchanges the stored refresh token for a new access token (#132).
 * Called once by the auth service; `apiRequest` uses it to retry a request that got a 401.
 */
export function registerTokenRefresher(refresher: TokenRefresher | null): void {
  tokenRefresher = refresher;
}

/** Single-flight refresh so concurrent 401s trigger only one `/auth/refresh` call. */
function refreshAccessTokenOnce(): Promise<TokenRefreshResult> {
  if (!tokenRefresher) return Promise.resolve("rejected");
  if (refreshInFlight) return refreshInFlight;
  const pending: Promise<TokenRefreshResult> = tokenRefresher()
    .then((outcome): TokenRefreshResult => {
      if (outcome === true || outcome === "refreshed") return "refreshed";
      if (outcome === "unavailable") return "unavailable";
      return "rejected";
    })
    .catch((): TokenRefreshResult => "unavailable")
    .finally(() => {
      refreshInFlight = null;
    });
  refreshInFlight = pending;
  return pending;
}

/** Auth routes that must never trigger a token refresh on 401 (prevents loops / logout races). */
const NO_REFRESH_PATHS = new Set([
  "/auth/refresh",
  "/auth/google",
  "/auth/dev/token",
  "/auth/admin/login",
  "/auth/password/setup",
  "/auth/logout",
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
    headers.set("Accept-Language", getRequestLocale());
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
    let refreshResult: TokenRefreshResult | "skipped" = "skipped";
    if (response.status === 401 && tokenRefresher && !NO_REFRESH_PATHS.has(normalizedPath)) {
      refreshResult = await refreshAccessTokenOnce();
      if (refreshResult === "refreshed") {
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

      if (
        shouldNotifyUnauthorized(response.status, refreshResult) &&
        onUnauthorizedCallback &&
        normalizedPath !== "/auth/logout"
      ) {
        onUnauthorizedCallback(response.status, normalizedMsg);
      }
      if (
        response.status === 403 &&
        onSuspendedAccountCallback &&
        normalizedPath !== "/auth/logout" &&
        isSuspendedAccountMessage(normalizedMsg)
      ) {
        onSuspendedAccountCallback();
      }

      return {
        ok: false,
        retryable: false,
        error: new ApiError(normalizedMsg, {
          status: response.status,
          code,
          isNetworkError: response.status === 401 && refreshResult === "unavailable",
        }),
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
    xhr.setRequestHeader("Accept-Language", getRequestLocale());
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

  let refreshResult: TokenRefreshResult | "skipped" = "skipped";
  if (result.status === 401 && tokenRefresher && !NO_REFRESH_PATHS.has(normalizedPath)) {
    refreshResult = await refreshAccessTokenOnce();
    if (refreshResult === "refreshed") {
      result = await sendUpload(respondedBaseUrl, normalizedPath, body, options);
    }
  }

  const { status, parsed } = result;
  if (status >= 200 && status < 300) return parsed as T;

  const message = extractErrorMessage(parsed, status);
  if (shouldNotifyUnauthorized(status, refreshResult) && onUnauthorizedCallback) {
    onUnauthorizedCallback(status, message);
  }
  if (status === 403 && onSuspendedAccountCallback && isSuspendedAccountMessage(message)) {
    onSuspendedAccountCallback();
  }
  throw new ApiError(message, {
    status,
    code: (parsed as { code?: string } | null)?.code,
    isNetworkError: status === 401 && refreshResult === "unavailable",
  });
}

/** Code of the `ApiError` thrown when this platform cannot read a streamed response (#259). */
export const STREAM_UNSUPPORTED_CODE = "STREAM_UNSUPPORTED";
/** Code of the `ApiError` thrown when a stream stayed silent for too long (#259). */
export const STREAM_IDLE_CODE = "STREAM_IDLE";

/** No event and no keep-alive comment (the API sends one every 15 s) for this long: the stream is dead. */
const STREAM_IDLE_TIMEOUT_MS = 30_000;

export interface ApiStreamOptions {
  body?: unknown;
  signal?: AbortSignal;
  /** Silence after which the stream is aborted. Defaults to 30 s. */
  idleTimeoutMs?: number;
}

/** True when a streamed body can be read here: `expo/fetch` (native) or the browser fetch (web) plus `TextDecoder`. */
export function isStreamingSupported(): boolean {
  return typeof TextDecoder !== "undefined" && typeof expoFetch === "function";
}

function streamUnsupported(reason: string): ApiError {
  return new ApiError(`Streaming is not available here: ${reason}`, { code: STREAM_UNSUPPORTED_CODE });
}

/** Same side effects as a failed `apiRequest`: sign-out on definitive 401, suspended-account flow on 403. */
function reportHttpFailure(
  status: number,
  message: string,
  refreshOutcome: TokenRefreshResult | "skipped",
): void {
  if (shouldNotifyUnauthorized(status, refreshOutcome) && onUnauthorizedCallback) {
    onUnauthorizedCallback(status, message);
  }
  if (status === 403 && onSuspendedAccountCallback && isSuspendedAccountMessage(message)) {
    onSuspendedAccountCallback();
  }
}

/** Reads the JSON error body of a non-2xx answer (400/401/403/404/429 come as JSON before the stream starts). */
async function toStreamHttpError(
  response: { status: number; text(): Promise<string> },
  refreshOutcome: TokenRefreshResult | "skipped",
): Promise<ApiError> {
  let parsed: unknown = null;
  try {
    const text = await response.text();
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  const message = extractErrorMessage(parsed, response.status);
  reportHttpFailure(response.status, message, refreshOutcome);
  return new ApiError(message, {
    status: response.status,
    code: (parsed as { code?: string } | null)?.code,
    isNetworkError: response.status === 401 && refreshOutcome === "unavailable",
  });
}

/**
 * Opens a Server-Sent Events response (#259) and yields its events as they arrive. Mirrors `apiRequest`: Bearer
 * header, the alternate base URLs, one silent token refresh + replay on a 401 before the stream starts, and the
 * unauthorized / suspended-account handlers. The 12 s request timeout only covers the wait for the response head;
 * after that an idle timer (default 30 s, reset by every chunk, keep-alive comments included) aborts a dead stream.
 *
 * Aborting `signal` — or breaking out of the loop — closes the connection on the client only; the server keeps
 * generating and stores the answer. Failures are `ApiError`s: `ABORTED`, `STREAM_UNSUPPORTED`, `STREAM_IDLE`,
 * `NETWORK_ERROR`, or the HTTP status of the refusal.
 */
export async function* apiStream(
  path: string,
  options: ApiStreamOptions = {},
): AsyncGenerator<SseEvent, void, void> {
  if (!isStreamingSupported()) throw streamUnsupported("no streaming fetch or TextDecoder");

  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const externalSignal = options.signal;
  if (externalSignal?.aborted) {
    throw new ApiError("The request was cancelled.", { code: "ABORTED" });
  }

  const idleMs = options.idleTimeoutMs ?? STREAM_IDLE_TIMEOUT_MS;
  const body = options.body !== undefined ? JSON.stringify(options.body) : undefined;
  // Rebuilt for each attempt so a refreshed access token is picked up.
  const send = (baseUrl: string, signal: AbortSignal) => {
    const headers = new Headers({ Accept: "text/event-stream", "Accept-Language": getRequestLocale() });
    if (body !== undefined) headers.set("Content-Type", "application/json");
    if (inMemoryAccessToken) headers.set("Authorization", `Bearer ${inMemoryAccessToken}`);
    return expoFetch(`${baseUrl}${normalizedPath}`, {
      method: "POST",
      headers,
      body,
      signal,
    });
  };

  let activeController: AbortController | null = null;
  const onExternalAbort = () => activeController?.abort();
  externalSignal?.addEventListener("abort", onExternalAbort, { once: true });

  let connectTimer: ReturnType<typeof setTimeout> | null = null;
  let idleFired = false;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;

  const clearConnectTimer = () => {
    if (connectTimer) clearTimeout(connectTimer);
    connectTimer = null;
  };
  const armConnectTimer = (controller: AbortController, onTimeout: () => void) => {
    clearConnectTimer();
    connectTimer = setTimeout(() => {
      onTimeout();
      controller.abort();
    }, REQUEST_TIMEOUT_MS);
  };
  const armIdleTimer = (controller: AbortController) => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleFired = true;
      controller.abort();
    }, idleMs);
  };

  try {
    const candidates = candidateBaseUrls();
    let response: Awaited<ReturnType<typeof expoFetch>> | null = null;
    let streamController: AbortController | null = null;
    let lastError: ApiError | null = null;
    let refreshResult: TokenRefreshResult | "skipped" = "skipped";

    for (let index = 0; index < candidates.length && !response; index++) {
      const baseUrl = candidates[index];
      const attemptController = new AbortController();
      activeController = attemptController;
      if (externalSignal?.aborted) {
        throw new ApiError("The request was cancelled.", { code: "ABORTED" });
      }
      let connectTimedOut = false;
      armConnectTimer(attemptController, () => {
        connectTimedOut = true;
      });
      try {
        let attempt = await send(baseUrl, attemptController.signal);
        clearConnectTimer();
        // A real HTTP answer means this host is the Orvia API: prefer it for the next requests.
        preferredBaseUrl = baseUrl;
        reportReachable();
        if (attempt.status === 401 && tokenRefresher && !NO_REFRESH_PATHS.has(normalizedPath)) {
          refreshResult = await refreshAccessTokenOnce();
          if (refreshResult === "refreshed") {
            connectTimedOut = false;
            armConnectTimer(attemptController, () => {
              connectTimedOut = true;
            });
            attempt = await send(baseUrl, attemptController.signal);
            clearConnectTimer();
            reportReachable();
          }
        }
        response = attempt;
        streamController = attemptController;
      } catch (err) {
        if (externalSignal?.aborted) {
          throw new ApiError("The request was cancelled.", { code: "ABORTED" });
        }
        if (err instanceof ApiError) throw err;
        lastError =
          connectTimedOut || (err instanceof Error && err.name === "AbortError")
            ? new ApiError("The request timed out. Check that the Orvia API is running and reachable.", {
                isNetworkError: true,
                code: "TIMEOUT",
              })
            : new ApiError(`Could not reach the Orvia server at ${baseUrl}.`, {
                isNetworkError: true,
                code: "NETWORK_ERROR",
              });
        reportNetworkError();
        if (index === candidates.length - 1) throw lastError;
      } finally {
        clearConnectTimer();
      }
    }
    if (!response || !streamController) {
      reportNetworkError();
      throw (
        lastError ??
        new ApiError("Could not reach the Orvia server.", { isNetworkError: true, code: "NETWORK_ERROR" })
      );
    }

    if (!response.ok) throw await toStreamHttpError(response, refreshResult);

    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().includes("text/event-stream")) {
      throw streamUnsupported("the server did not answer with an event stream");
    }
    if (!response.body) throw streamUnsupported("the response body is not readable");

    reader = response.body.getReader();
    const decoder = new TextDecoder();
    const parser = createSseParser();
    const streamAbortPromise = new Promise<never>((_resolve, reject) => {
      const fail = () => reject(new DOMException("Aborted", "AbortError"));
      if (streamController.signal.aborted) fail();
      else streamController.signal.addEventListener("abort", fail, { once: true });
    });
    streamAbortPromise.catch(() => undefined);
    armIdleTimer(streamController);

    while (true) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await Promise.race([reader.read(), streamAbortPromise]);
      } catch {
        if (externalSignal?.aborted) {
          throw new ApiError("The request was cancelled.", { code: "ABORTED" });
        }
        reportNetworkError();
        throw idleFired
          ? new ApiError("The answer stream went silent.", { isNetworkError: true, code: STREAM_IDLE_CODE })
          : new ApiError("The connection to the Orvia server was lost.", {
              isNetworkError: true,
              code: "NETWORK_ERROR",
            });
      }
      if (!chunk.done) reportReachable();
      const text = chunk.done
        ? decoder.decode(undefined, { stream: false })
        : decoder.decode(chunk.value, { stream: true });
      if (text) {
        const { events } = parser.push(text);
        for (const event of events) yield event;
      }
      if (chunk.done) return;
      armIdleTimer(streamController);
    }
  } finally {
    clearConnectTimer();
    if (idleTimer) clearTimeout(idleTimer);
    externalSignal?.removeEventListener("abort", onExternalAbort);
    // Closes the connection when the consumer stops early (Stop button, leaving the screen).
    reader?.cancel().catch(() => {});
    activeController?.abort();
  }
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
  stream: apiStream,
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
