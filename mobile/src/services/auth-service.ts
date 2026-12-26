import type { AuthenticatedUser } from "@/models/auth";
import {
  ApiError,
  apiClient,
  ensureDevSessionIfConfigured,
  registerTokenRefresher,
  setAccessToken,
} from "./api";
import { getOrCreateDeviceId } from "./device-id";
import { signInWithGoogleNative, signOutFromGoogleNative } from "./google-sign-in";
import { GoogleSignInCancelledError } from "./google-sign-in-errors";
import { loadRefreshToken, saveRefreshToken } from "./token-store";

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

async function applyTokenPair(pair: AuthTokenPair): Promise<void> {
  setAccessToken(pair.accessToken);
  await saveRefreshToken(pair.refreshToken);
}

async function clearStoredSession(): Promise<void> {
  setAccessToken(null);
  await saveRefreshToken(null);
}

/** True when the API definitively rejected the session (as opposed to offline / server error). */
function isSessionRejected(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 401 || error.status === 403);
}

async function refreshWithStoredToken(): Promise<boolean> {
  const refreshToken = await loadRefreshToken();
  if (!refreshToken) return false;
  try {
    const pair = await apiClient.post<AuthTokenPair>("/auth/refresh", { refreshToken });
    await applyTokenPair(pair);
    return true;
  } catch (error) {
    // Expired / revoked session (or reuse detected): drop it and go back to the login screen.
    // A network / server failure keeps the stored token so the next start can restore it.
    if (isSessionRejected(error)) {
      await saveRefreshToken(null);
      setAccessToken(null);
    }
    return false;
  }
}

export const authService = {
  /**
   * Restores the session at app start (#132):
   *  1. stored refresh token → `POST /auth/refresh` (rotates the token) → `GET /auth/me`
   *  2. no usable session → dev bypass if `EXPO_PUBLIC_DEV_EMAIL` is configured (AUTH_DEV_TOOLS API)
   *  3. otherwise `null` → the app shows the sign-in screen
   */
  async restoreSession(): Promise<AuthenticatedUser | null> {
    if (await refreshWithStoredToken()) {
      try {
        return await authService.fetchCurrentUser();
      } catch (error) {
        // /auth/me failed on a fresh token (account suspended/removed): fall through.
        if (isSessionRejected(error)) {
          await clearStoredSession();
        }
        return null;
      }
    }

    if (await ensureDevSessionIfConfigured()) {
      try {
        return await authService.fetchCurrentUser();
      } catch {
        setAccessToken(null);
        return null;
      }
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

  /** Ends the session server-side (refresh + access tokens stop working), then locally. */
  async logout(): Promise<void> {
    try {
      await apiClient.post("/auth/logout");
    } catch {
      // Clear local credentials even if the server is offline.
    }
    await clearStoredSession();
    await signOutFromGoogleNative().catch(() => {});
  },
};

// `apiRequest` calls this on a 401 to retry once with a refreshed access token.
registerTokenRefresher(() => authService.refreshTokens());
