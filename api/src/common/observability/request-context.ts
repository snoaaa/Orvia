import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { ApiLocale } from '../i18n/request-locale.util.js';

export const REQUEST_ID_HEADER = 'X-Request-Id';

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

export interface RequestContextStore {
  requestId: string;
  /** Language asked for by the caller (#305), null when the request did not say. */
  locale?: ApiLocale | null;
}

const requestContextStorage = new AsyncLocalStorage<RequestContextStore>();

export function sanitizeRequestId(candidate?: string | null): string {
  if (typeof candidate === 'string') {
    const cleaned = candidate.trim();
    if (REQUEST_ID_PATTERN.test(cleaned)) {
      return cleaned;
    }
  }
  return randomUUID();
}

export function getRequestId(): string | null {
  return requestContextStorage.getStore()?.requestId ?? null;
}

/** Language of the current request, null outside a request or when the caller did not say. */
export function getRequestLocale(): ApiLocale | null {
  return requestContextStorage.getStore()?.locale ?? null;
}

/** Without `locale`, work started from a request keeps the language of that request. */
export function runWithRequestContext<T>(
  requestId: string | null | undefined,
  fn: () => T,
  locale: ApiLocale | null = getRequestLocale(),
): T {
  const safeId = sanitizeRequestId(requestId);
  return requestContextStorage.run({ requestId: safeId, locale }, fn);
}

export function getCorrelationHeaders(explicitRequestId?: string | null): Record<string, string> {
  const resolved = explicitRequestId
    ? sanitizeRequestId(explicitRequestId)
    : sanitizeRequestId(getRequestId());
  return { [REQUEST_ID_HEADER]: resolved };
}
