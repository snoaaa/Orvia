import type { AuthenticatedUser } from "@/models/auth";
import {
  accessTokenExpiresAt,
  isAccessTokenFresh,
  type StoredSessionTokens,
} from "@/utils/auth-helpers";
import { decideSessionRestore, type SessionRestoreAttempt } from "@/utils/session-restore";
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
import {
  loadCachedUser,
  loadStoredTokens,
  saveCachedUser,
  saveStoredTokens,
} from "./token-store";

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

let refreshInFlight: Promise<SessionRestoreAttempt> | null = null;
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
  await saveCachedUser(null);
}

/** True when the API definitively rejected the session (as opposed to offline / server error). */
function isSessionRejected(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 401 || error.status === 403);
}

/**
 * Rotates the stored refresh token.
 *  - `success`: new token pair stored;
 *  - `rejected`: the API refused it (401/403) — the stored session + cached profile are cleared;
 *  - `unavailable`: network/server failure — the stored tokens and cached profile are kept so the
 *    next launch / next request can restore the session;
 *  - `skipped`: no refresh token stored.
 */
async function refreshOutcome(): Promise<SessionRestoreAttempt> {
  lastRefreshFailedTransiently = false;
  const { refreshToken } = await loadStoredTokens();
  if (!refreshToken) return "skipped";
  try {
    const pair = await apiClient.post<AuthTokenPair>("/auth/refresh", { refreshToken });
    await applyTokenPair(pair);
    return "success";
  } catch (error) {
    // Expired / revoked session (or reuse detected): drop it and go back to the login screen
    // ("sign out if refresh fails", #133). A network / server failure keeps the stored tokens
    // so the next start can restore the session.
    if (isSessionRejected(error)) {
      await clearStoredSession();
      return "rejected";
    }
    lastRefreshFailedTransiently = true;
    return "unavailable";
  }
}

interface FetchMeResult {
  outcome: SessionRestoreAttempt;
  user: AuthenticatedUser | null;
}

/** `GET /auth/me`; clears the stored session when the API rejects it with 401/403. */
async function fetchMeOutcome(): Promise<FetchMeResult> {
  try {
    const user = await authService.fetchCurrentUser();
    return { outcome: "success", user };
  } catch (error) {
    const preserveOnTransientRefreshFailure =
      error instanceof ApiError && error.status === 401 && lastRefreshFailedTransiently;
    if (isSessionRejected(error) && !preserveOnTransientRefreshFailure) {
      await clearStoredSession();
      return { outcome: "rejected", user: null };
    }
    // Network / server unavailable (or the refresh already failed transiently): keep the stored
    // session so the user stays signed in and offline content remains available.
    return { outcome: "unavailable", user: null };
  }
}

/** Used by the dev bypass path: returns the profile or null (clearing only on a definitive rejection). */
async function tryFetchCurrentUser(): Promise<AuthenticatedUser | null> {
  return (await fetchMeOutcome()).user;
}

export const authService = {
  /**
   * Restores the session at app start (#132, #133) and keeps the user signed in until they log
   * out (or the API definitively rejects the session / suspends the account):
   *  1. a stored, unexpired access token → `GET /auth/me` (no network round-trip to refresh);
   *     a 401 from any request is refreshed once automatically by `api-client`
   *  2. otherwise the stored refresh token → `POST /auth/refresh` (rotates) → `GET /auth/me`
   *  3. network unavailable at launch → cached `/auth/me` profile + stored access token: the app
   *     opens **signed in offline** (offline spaces stay readable); once the network returns the
   *     next API call refreshes the expired access token automatically
   *  4. a definitive rejection (401/403) clears tokens + cached profile → sign-in screen
   *  5. no usable session → dev bypass if `EXPO_PUBLIC_DEV_EMAIL` is configured (AUTH_DEV_TOOLS)
   */
  async restoreSession(): Promise<AuthenticatedUser | null> {
    const stored = await loadStoredTokens();
    const cachedUser = await loadCachedUser();
    const hasStoredSession = Boolean(stored.accessToken || stored.refreshToken);

    if (!hasStoredSession) {
      if (await ensureDevSessionIfConfigured()) {
        return tryFetchCurrentUser();
      }
      return null;
    }

    const tokenFresh = isAccessTokenFresh(stored.accessToken, stored.accessTokenExpiresAt);
    let fetchMe: SessionRestoreAttempt = "skipped";
    let refresh: SessionRestoreAttempt = "skipped";
    let user: AuthenticatedUser | null = null;

    if (tokenFresh && stored.accessToken) {
      // Tokens survived the app restart — use the access token straight away.
      setAccessToken(stored.accessToken);
      const result = await fetchMeOutcome();
      fetchMe = result.outcome;
      user = result.user;
    }

    if (fetchMe !== "success" && fetchMe !== "rejected") {
      refresh = await refreshOutcome();
      if (refresh === "success") {
        const result = await fetchMeOutcome();
        fetchMe = result.outcome;
        user = result.user;
      }
    }

    const decision = decideSessionRestore({
      hasStoredSession,
      hasAccessToken: Boolean(stored.accessToken),
      hasCachedUser: Boolean(cachedUser),
      fetchMe,
      refresh,
    });

    if (decision === "authenticated" && user) {
      return user;
    }
    if (decision === "authenticated_offline" && cachedUser) {
      // Re-enable the stored access token for the authenticated shell. If it has expired, the
      // first successful network call gets a 401 and api-client refreshes it transparently.
      if (!getAccessToken() && stored.accessToken) {
        setAccessToken(stored.accessToken);
      }
      return cachedUser;
    }
    if (decision === "authenticated" && !user && cachedUser && stored.accessToken) {
      if (!getAccessToken()) setAccessToken(stored.accessToken);
      return cachedUser;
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

  /** Exchanges the stored refresh token and reports whether failure was rejected vs transient. */
  async refreshTokensOutcome(): Promise<SessionRestoreAttempt> {
    if (!refreshInFlight) {
      refreshInFlight = refreshOutcome().finally(() => {
        refreshInFlight = null;
      });
    }
    return refreshInFlight;
  },

  /** Exchanges the stored refresh token for a new pair (single-flight, used on 401 retry). */
  async refreshTokens(): Promise<boolean> {
    return (await authService.refreshTokensOutcome()) === "success";
  },

  async fetchCurrentUser(): Promise<AuthenticatedUser> {
    const user = await apiClient.get<AuthenticatedUser>("/auth/me");
    // Keep the last known profile so the next launch can restore the session offline.
    await saveCachedUser(user).catch(() => {});
    return user;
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

// `apiRequest` calls this on a 401 to retry once with a refreshed access token, preserving the
// offline session when refresh fails transiently rather than with 401/403.
registerTokenRefresher(async () => {
  const outcome = await authService.refreshTokensOutcome();
  if (outcome === "success") return "refreshed";
  if (outcome === "unavailable") return "unavailable";
  return "rejected";
});
