import { useI18n } from "@/i18n";
import {
  ApiError,
  GoogleSignInCancelledError,
  GoogleSignInNotConfiguredError,
  GoogleSignInUnavailableError,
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
  const { signInWithGoogle, sessionEndNotice } = useAppSession();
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

  return { isSigningIn, error, notice, signIn };
}
