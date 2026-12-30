import type { AuthenticatedUser } from "@/models/auth";
import {
  accessTokenExpiresAt,
  isAccessTokenFresh,
  type StoredSessionTokens,
} from "@/utils/auth-helpers";
import {
  ApiError,
  apiClient,
  ensureDevSessionIfConfigured,
  getAccessToken,
  registerTokenRefresher,
  setAccessToken,
} from "./api";
import { getOrCreateDeviceId } from "./device-id";
import { signInWithGoogleNative, signOutFromGoogleNative } from "./google-sign-in";
import { GoogleSignInCancelledError } from "./google-sign-in-errors";
import { loadStoredTokens, saveStoredTokens } from "./token-store";

/** Token pair returned by `POST /auth/google` and `POST /auth/refresh` (rotation). */
export interface AuthTokenPair {
  accessToken: string;
  refreshToken: string;
  tokenType: string;
  /** Access token lifetime in seconds (15 min by default). */
  expiresIn: number;
  sessionId: string;
  /** Absolute session end (refreshing does not extend it). */
  refreshExpiresAt: string;
}

let refreshInFlight: Promise<boolean> | null = null;
let lastRefreshFailedTransiently = false;

/** Persists the pair (SecureStore: access + refresh + expiry) and enables it in memory. */
async function applyTokenPair(pair: AuthTokenPair): Promise<void> {
  setAccessToken(pair.accessToken);
  const stored: StoredSessionTokens = {
    accessToken: pair.accessToken,
    refreshToken: pair.refreshToken,
    accessTokenExpiresAt: accessTokenExpiresAt(pair.expiresIn),
  };
  await saveStoredTokens(stored);
}

async function clearStoredSession(): Promise<void> {
  setAccessToken(null);
  await saveStoredTokens({
    accessToken: null,
    refreshToken: null,
    accessTokenExpiresAt: null,
  });
}

/** True when the API definitively rejected the session (as opposed to offline / server error). */
function isSessionRejected(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 401 || error.status === 403);
}

async function refreshWithStoredToken(): Promise<boolean> {
  lastRefreshFailedTransiently = false;
  const { refreshToken } = await loadStoredTokens();
  if (!refreshToken) return false;
  try {
    const pair = await apiClient.post<AuthTokenPair>("/auth/refresh", { refreshToken });
    await applyTokenPair(pair);
    return true;
  } catch (error) {
    // Expired / revoked session (or reuse detected): drop it and go back to the login screen
    // ("sign out if refresh fails", #133). A network / server failure keeps the stored tokens
    // so the next start can restore the session.
    if (isSessionRejected(error)) {
      await clearStoredSession();
    } else {
      lastRefreshFailedTransiently = true;
    }
    return false;
  }
}

/** `GET /auth/me`; clears the stored session when the API rejects it with 401/403. */
async function tryFetchCurrentUser(): Promise<AuthenticatedUser | null> {
  try {
    return await authService.fetchCurrentUser();
  } catch (error) {
    const preserveOnTransientRefreshFailure =
      error instanceof ApiError && error.status === 401 && lastRefreshFailedTransiently;
    if (isSessionRejected(error) && !preserveOnTransientRefreshFailure) {
      await clearStoredSession();
    }
    return null;
  }
}

export const authService = {
  /**
   * Restores the session at app start (#132, #133):
   *  1. a stored, unexpired access token → `GET /auth/me` (no network round-trip to refresh);
   *     a 401 from any request is refreshed once automatically by `api-client`
   *  2. otherwise the stored refresh token → `POST /auth/refresh` (rotates) → `GET /auth/me`
   *  3. no usable session → dev bypass if `EXPO_PUBLIC_DEV_EMAIL` is configured (AUTH_DEV_TOOLS)
   *  4. otherwise `null` → the app shows the sign-in screen
   */
  async restoreSession(): Promise<AuthenticatedUser | null> {
    const stored = await loadStoredTokens();

    if (isAccessTokenFresh(stored.accessToken, stored.accessTokenExpiresAt)) {
      // Tokens survived the app restart — use the access token straight away.
      setAccessToken(stored.accessToken);
      const me = await tryFetchCurrentUser();
      if (me) return me;
      if (lastRefreshFailedTransiently) return null;
    }

    if (await refreshWithStoredToken()) {
      const me = await tryFetchCurrentUser();
      if (me) return me;
    }

    if (await ensureDevSessionIfConfigured()) {
      return tryFetchCurrentUser();
    }
    return null;
  },

  /**
   * Real Google sign-in (#132): native Google account flow → ID token → `POST /auth/google`
   * with `client: "mobile"` and this install's `deviceId` → session tokens + `GET /auth/me`.
   * Throws `GoogleSignInCancelledError`/`NotConfigured…`/`ApiError` for the view-model to map.
   */
  async signInWithGoogle(): Promise<AuthenticatedUser> {
    const idToken = await signInWithGoogleNative();
    if (!idToken) {
      throw new GoogleSignInCancelledError();
    }
    const deviceId = await getOrCreateDeviceId();
    const pair = await apiClient.post<AuthTokenPair>("/auth/google", {
      idToken,
      deviceId,
      client: "mobile",
    });
    await applyTokenPair(pair);
    return authService.fetchCurrentUser();
  },

  /** Exchanges the stored refresh token for a new pair (single-flight, used on 401 retry). */
  async refreshTokens(): Promise<boolean> {
    if (!refreshInFlight) {
      refreshInFlight = refreshWithStoredToken().finally(() => {
        refreshInFlight = null;
      });
    }
    return refreshInFlight;
  },

  async fetchCurrentUser(): Promise<AuthenticatedUser> {
    return apiClient.get<AuthenticatedUser>("/auth/me");
  },

  /** Clears persisted OS-keystore tokens and Google SDK credentials without a network request. */
  async clearLocalSession(): Promise<void> {
    await clearStoredSession();
    await signOutFromGoogleNative().catch(() => {});
  },

  /** Asks the API to end the session attached to `accessToken` without touching current in-memory tokens. */
  async revokeSession(accessToken: string | null): Promise<void> {
    if (!accessToken) return;
    try {
      await apiClient.post("/auth/logout", undefined, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
    } catch {
      // Best effort: local credentials and offline data are already cleared.
    }
  },

  /** Clears local credentials first (safe if offline or killed mid-request), then revokes server-side. */
  async logout(): Promise<void> {
    const token = getAccessToken();
    await authService.clearLocalSession();
    await authService.revokeSession(token);
  },
};

// `apiRequest` calls this on a 401 to retry once with a refreshed access token.
registerTokenRefresher(() => authService.refreshTokens());
