import { getGoogleIosClientId, getGoogleWebClientId } from "@/config/env";
import {
  GoogleOneTapSignIn,
  isCancelledResponse,
  isErrorWithCode,
  isNoSavedCredentialFoundResponse,
  isSuccessResponse,
  statusCodes,
  type OneTapResponse,
} from "react-native-nitro-google-signin";
import { GoogleSignInConfigurationError, GoogleSignInNotConfiguredError } from "./google-sign-in-errors";

/**
 * Native Google Sign-In bridge (#132) — Android / iOS build only (Metro resolves the `.web.ts`
 * variant for the web bundle).
 *
 * Flow (per `react-native-nitro-google-signin` docs):
 *   1. `signIn()`        — silent / saved credential (Credential Manager on Android)
 *   2. `createAccount()` — account picker with all Google accounts on the device
 *   3. `presentExplicitSignIn()` — explicit "Sign in with Google" UI (also lets adding an account)
 *
 * Returns the Google ID token (JWT) to send to `POST /auth/google`; the backend verifies it
 * (issuer, audience, expiry, email_verified) and links it to the internal profile.
 */

let configuredWebClientId: string | null = null;

function ensureConfigured(): void {
  const webClientId = getGoogleWebClientId();
  if (!webClientId) {
    throw new GoogleSignInNotConfiguredError();
  }
  if (configuredWebClientId === webClientId) return;

  GoogleOneTapSignIn.configure({
    // Explicit Web client ID: no google-services.json / Firebase needed (docs "without Firebase").
    webClientId,
    iosClientId: getGoogleIosClientId() ?? undefined,
  });
  configuredWebClientId = webClientId;
}

async function runSignInCascade(): Promise<OneTapResponse> {
  await GoogleOneTapSignIn.checkPlayServices();

  let response = await GoogleOneTapSignIn.signIn();
  if (isNoSavedCredentialFoundResponse(response)) {
    response = await GoogleOneTapSignIn.createAccount();
  }
  if (isNoSavedCredentialFoundResponse(response)) {
    response = await GoogleOneTapSignIn.presentExplicitSignIn();
  }
  return response;
}

/** Runs the native Google account flow. Returns `null` when the user cancels. */
export async function signInWithGoogleNative(): Promise<string | null> {
  ensureConfigured();

  try {
    const response = await runSignInCascade();

    if (isSuccessResponse(response)) {
      return response.data.idToken;
    }
    if (isCancelledResponse(response)) {
      return null;
    }
    throw new Error("Unexpected Google sign-in response.");
  } catch (error) {
    if (error instanceof GoogleSignInNotConfiguredError) throw error;
    if (isErrorWithCode(error) && error.code === statusCodes.DEVELOPER_ERROR) {
      // Android: package `com.orvia.mobileapp` + the APK signing SHA-1 must be registered as an
      // Android OAuth client in the same Google Cloud project as EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID.
      throw new GoogleSignInConfigurationError();
    }
    if (isErrorWithCode(error) && error.code === statusCodes.SIGN_IN_CANCELLED) {
      return null;
    }
    throw error;
  }
}

/** Clears the Google SDK's saved credential so the next sign-in shows the account picker again. */
export async function signOutFromGoogleNative(): Promise<void> {
  if (!configuredWebClientId) return;
  try {
    await GoogleOneTapSignIn.signOut();
  } catch {
    // Best-effort: the Orvia session is already cleared locally.
  }
}
