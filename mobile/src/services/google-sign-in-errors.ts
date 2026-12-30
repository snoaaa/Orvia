/**
 * Errors raised by the native Google Sign-In bridge (#132). Kept in a platform-neutral module so
 * the view-model can distinguish them from API errors with `instanceof` on every platform.
 */

/** The user dismissed the Google account sheet / consent UI — not a failure. */
export class GoogleSignInCancelledError extends Error {
  constructor() {
    super("Google sign-in was cancelled by the user.");
    this.name = "GoogleSignInCancelledError";
  }
}

/** `EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID` is missing from the build. */
export class GoogleSignInNotConfiguredError extends Error {
  constructor() {
    super("Google sign-in is not configured: EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID is missing.");
    this.name = "GoogleSignInNotConfiguredError";
  }
}

/**
 * Google rejected the native flow as a developer error (Android: package name / signing SHA-1
 * not registered as an Android OAuth client, or the Web client ID used as `webClientId` is wrong).
 */
export class GoogleSignInConfigurationError extends Error {
  constructor() {
    super("Google sign-in is misconfigured for this build (Android OAuth client / SHA-1).");
    this.name = "GoogleSignInConfigurationError";
  }
}

/** Google Sign-In is only available in the native (Android / iOS) app, not in the web build. */
export class GoogleSignInUnavailableError extends Error {
  constructor() {
    super("Google Sign-In is only available in the mobile app.");
    this.name = "GoogleSignInUnavailableError";
  }
}
