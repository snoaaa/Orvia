import { GoogleSignInUnavailableError } from "./google-sign-in-errors";

/**
 * Web fallback of the native Google Sign-In bridge (#132). The Orvia web app is the Next/React
 * portal with its own Google login; this mobile project's web preview cannot use the native SDK.
 */

export async function signInWithGoogleNative(): Promise<string | null> {
  throw new GoogleSignInUnavailableError();
}

export async function signOutFromGoogleNative(): Promise<void> {
  // Nothing to clear on web.
}
