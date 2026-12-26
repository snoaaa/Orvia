import Constants from "expo-constants";
import { Platform } from "react-native";

const DEFAULT_API_PORT = 8084;

/**
 * Resolves the API base URL from `EXPO_PUBLIC_API_URL`, falling back to the
 * Metro packager LAN host on physical devices or the local host/emulator loop.
 */
export function getApiBaseUrl(): string {
  const explicit = process.env.EXPO_PUBLIC_API_URL?.trim();
  if (explicit) {
    return explicit.replace(/\/+$/, "");
  }

  const hostUri =
    Constants.expoConfig?.hostUri ??
    (
      Constants as unknown as {
        manifest2?: { extra?: { expoGo?: { debuggerHost?: string } } };
      }
    ).manifest2?.extra?.expoGo?.debuggerHost;

  if (hostUri) {
    const host = hostUri.split(":")[0];
    if (
      host &&
      host !== "localhost" &&
      host !== "127.0.0.1" &&
      !host.endsWith(".exp.direct")
    ) {
      return `http://${host}:${DEFAULT_API_PORT}`;
    }
  }

  const localHost =
    Platform.OS === "android" && !Constants.isDevice ? "10.0.2.2" : "localhost";

  return `http://${localHost}:${DEFAULT_API_PORT}`;
}

export function getEnvAccessToken(): string | null {
  return process.env.EXPO_PUBLIC_ACCESS_TOKEN?.trim() || null;
}

export function getEnvDevEmail(): string | null {
  return process.env.EXPO_PUBLIC_DEV_EMAIL?.trim() || null;
}

/**
 * Google OAuth **Web** client ID (#132) — the audience of the Google ID token the API verifies
 * (same Google Cloud project as the web portal). Passed explicitly to the native Google
 * Sign-In SDK, so no `google-services.json` / Firebase is needed.
 */
export function getGoogleWebClientId(): string | null {
  return process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID?.trim() || null;
}

/** Google OAuth iOS client ID (#132) — only needed to sign in on iOS without Firebase config. */
export function getGoogleIosClientId(): string | null {
  return process.env.EXPO_PUBLIC_GOOGLE_IOS_CLIENT_ID?.trim() || null;
}
