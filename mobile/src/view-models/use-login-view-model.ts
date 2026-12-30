import { getEnvDevEmail } from "@/config/env";
import { useI18n } from "@/i18n";
import {
  ApiError,
  GoogleSignInCancelledError,
  GoogleSignInConfigurationError,
  GoogleSignInNotConfiguredError,
  GoogleSignInUnavailableError,
  ensureDevSessionIfConfigured,
} from "@/services";
import { useCallback, useState } from "react";
import { useAppSession } from "./app-session-context";

/**
 * Sign-in screen view-model (#132): runs the real Google sign-in flow
 * (`useAppSession().signInWithGoogle` → native Google ID token → `POST /auth/google`),
 * exposes the busy state and a localized error message for the login screen.
 */
export function useLoginViewModel() {
  const { translations } = useI18n();
  const { signInWithGoogle, refreshSession, sessionEndNotice } = useAppSession();
  // Development builds only (getEnvDevEmail is null when `__DEV__` is false): sign in with
  // EXPO_PUBLIC_DEV_EMAIL through /auth/dev/token, for Expo web where Google sign-in does not work.
  const devEmail = getEnvDevEmail();
  const [isSigningIn, setIsSigningIn] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Explanation kept after a session ended by itself (#134) — e.g. the account was suspended.
  const notice =
    sessionEndNotice === "suspended" ? translations.auth.accountSuspended : null;

  const signIn = useCallback(async () => {
    if (isSigningIn) return;
    setError(null);
    setIsSigningIn(true);
    try {
      await signInWithGoogle();
      // On success the session status becomes "authenticated" and the root navigator leaves
      // the login screen; no local state change is needed here.
    } catch (err) {
      if (err instanceof GoogleSignInCancelledError) {
        // User closed the Google sheet / consent screen: no error banner.
      } else if (err instanceof GoogleSignInNotConfiguredError) {
        setError(translations.auth.errorNotConfigured);
      } else if (err instanceof GoogleSignInConfigurationError) {
        setError(translations.auth.errorGoogleConfig);
      } else if (err instanceof GoogleSignInUnavailableError) {
        setError(translations.auth.errorUnavailable);
      } else if (err instanceof ApiError && err.isNetworkError) {
        setError(translations.auth.errorNetwork);
      } else if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        // Unknown Google account, suspended account, disallowed school domain, admin account.
        setError(translations.auth.errorDenied);
      } else {
        setError(translations.auth.errorGeneric);
      }
    } finally {
      setIsSigningIn(false);
    }
  }, [isSigningIn, signInWithGoogle, translations]);

  const signInAsDev = useCallback(async () => {
    if (isSigningIn || !devEmail) return;
    setError(null);
    setIsSigningIn(true);
    try {
      if (!(await ensureDevSessionIfConfigured())) {
        setError(translations.auth.errorNetwork);
        return;
      }
      const me = await refreshSession();
      if (!me) setError(translations.auth.errorGeneric);
    } catch {
      setError(translations.auth.errorGeneric);
    } finally {
      setIsSigningIn(false);
    }
  }, [devEmail, isSigningIn, refreshSession, translations]);

  return { isSigningIn, error, notice, signIn, devEmail, signInAsDev };
}
