import { getApiBaseUrl, getEnvAccessToken, getEnvDevEmail } from "@/config/env";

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

const REQUEST_TIMEOUT_MS = 12_000;

export async function apiRequest<T>(
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const baseUrl = getApiBaseUrl();
  const url = `${baseUrl}${path.startsWith("/") ? path : `/${path}`}`;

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

  const headers = new Headers(init.headers);
  if (!headers.has("Content-Type") && init.body && !(init.body instanceof FormData)) {
    headers.set("Content-Type", "application/json");
  }
  if (inMemoryAccessToken && !headers.has("Authorization")) {
    headers.set("Authorization", `Bearer ${inMemoryAccessToken}`);
  }

  try {
    const response = await fetch(url, {
      ...init,
      headers,
      signal: controller.signal,
    });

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

      throw new ApiError(normalizedMsg, { status: response.status, code });
    }

    return parsed as T;
  } catch (err) {
    if (err instanceof ApiError) throw err;
    if (err instanceof Error && err.name === "AbortError") {
      if (!timedOut && externalSignal?.aborted) {
        throw new ApiError("The request was cancelled.", {
          isNetworkError: false,
          code: "ABORTED",
        });
      }
      throw new ApiError(
        "The request timed out. Check that the Orvia API is running and reachable.",
        { isNetworkError: true, code: "TIMEOUT" },
      );
    }
    throw new ApiError(
      `Could not reach the Orvia server at ${baseUrl}.`,
      { isNetworkError: true, code: "NETWORK_ERROR" },
    );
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

/**
 * Sends a multipart body with upload progress. `fetch` cannot report upload
 * progress, so this uses XMLHttpRequest, which behaves the same in React
 * Native and in the browser. It has its own (long) timeout instead of the
 * short JSON request timeout, and reuses the Bearer token, ApiError and 401
 * handler of `apiRequest`.
 */
export function apiUpload<T>(
  path: string,
  body: FormData,
  { onProgress, signal }: ApiUploadOptions = {},
): Promise<T> {
  const baseUrl = getApiBaseUrl();
  const url = `${baseUrl}${path.startsWith("/") ? path : `/${path}`}`;

  return new Promise<T>((resolve, reject) => {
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
      let parsed: unknown = null;
      const text = xhr.responseText;
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = { message: text };
        }
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(parsed as T);
        return;
      }
      const message = extractErrorMessage(parsed, xhr.status);
      if (xhr.status === 401 && onUnauthorizedCallback) {
        onUnauthorizedCallback(xhr.status, message);
      }
      reject(
        new ApiError(message, {
          status: xhr.status,
          code: (parsed as { code?: string } | null)?.code,
        }),
      );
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

export interface ApiHealthResponse {
  status: string;
  database?: string;
}

export const apiClient = {
  getBaseUrl: getApiBaseUrl,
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

export async function ensureDevSessionIfConfigured(): Promise<boolean> {
  if (inMemoryAccessToken) return true;
  const devEmail = getEnvDevEmail();
  if (!devEmail) return false;

  try {
    const res = await apiClient.post<{ accessToken?: string }>("/auth/dev/token", {
      email: devEmail,
    });
    if (res?.accessToken) {
      setAccessToken(res.accessToken);
      return true;
    }
  } catch {
    // Dev tools may be disabled on the API; caller stays unauthenticated.
  }
  return false;
}
