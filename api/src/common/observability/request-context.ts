import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

export const REQUEST_ID_HEADER = 'X-Request-Id';

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

export interface RequestContextStore {
  requestId: string;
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

export function runWithRequestContext<T>(requestId: string | null | undefined, fn: () => T): T {
  const safeId = sanitizeRequestId(requestId);
  return requestContextStorage.run({ requestId: safeId }, fn);
}

export function getCorrelationHeaders(explicitRequestId?: string | null): Record<string, string> {
  const resolved = explicitRequestId
    ? sanitizeRequestId(explicitRequestId)
    : sanitizeRequestId(getRequestId());
  return { [REQUEST_ID_HEADER]: resolved };
}
