/**
 * Pure helpers for the secure session-token storage (#133).
 *
 * Kept dependency-free so the node test script can `require` this file directly
 * (mobile/scripts/auth-helpers.test.cjs).
 */

/** Consider the access token expired this long before its real expiry (clock/latency margin). */
export const ACCESS_TOKEN_EXPIRY_SKEW_MS = 30_000;

/** The persisted session: both tokens + the access-token deadline (epoch milliseconds). */
export interface StoredSessionTokens {
  accessToken: string | null;
  refreshToken: string | null;
  accessTokenExpiresAt: number | null;
}

export const EMPTY_STORED_TOKENS: StoredSessionTokens = {
  accessToken: null,
  refreshToken: null,
  accessTokenExpiresAt: null,
};

/** Converts the API `expiresIn` (seconds) into an absolute expiration timestamp (ms). */
export function accessTokenExpiresAt(
  expiresInSeconds: number,
  nowMs: number = Date.now(),
): number {
  const seconds =
    typeof expiresInSeconds === "number" && Number.isFinite(expiresInSeconds) && expiresInSeconds > 0
      ? expiresInSeconds
      : 0;
  return nowMs + Math.round(seconds * 1000);
}

/** True when a stored access token exists and is not expired (with a safety margin). */
export function isAccessTokenFresh(
  accessToken: string | null,
  expiresAt: number | null,
  nowMs: number = Date.now(),
  skewMs: number = ACCESS_TOKEN_EXPIRY_SKEW_MS,
): boolean {
  if (!accessToken || typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) {
    return false;
  }
  return expiresAt - skewMs > nowMs;
}

/** Parses the JSON blob saved in SecureStore; returns empty tokens for missing/invalid data. */
export function parseStoredTokens(raw: string | null): StoredSessionTokens {
  if (!raw) return { ...EMPTY_STORED_TOKENS };
  try {
    const parsed = JSON.parse(raw) as {
      accessToken?: unknown;
      refreshToken?: unknown;
      accessTokenExpiresAt?: unknown;
    } | null;
    if (!parsed || typeof parsed !== "object") return { ...EMPTY_STORED_TOKENS };
    return {
      accessToken:
        typeof parsed.accessToken === "string" && parsed.accessToken.length > 0
          ? parsed.accessToken
          : null,
      refreshToken:
        typeof parsed.refreshToken === "string" && parsed.refreshToken.length > 0
          ? parsed.refreshToken
          : null,
      accessTokenExpiresAt:
        typeof parsed.accessTokenExpiresAt === "number" &&
        Number.isFinite(parsed.accessTokenExpiresAt)
          ? parsed.accessTokenExpiresAt
          : null,
    };
  } catch {
    return { ...EMPTY_STORED_TOKENS };
  }
}

/** Serializes the tokens for SecureStore; `null` when there is nothing to persist. */
export function serializeStoredTokens(tokens: StoredSessionTokens): string | null {
  if (!tokens.accessToken && !tokens.refreshToken) return null;
  return JSON.stringify({
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    accessTokenExpiresAt: tokens.accessTokenExpiresAt,
  });
}
