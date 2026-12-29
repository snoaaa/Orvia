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

function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

/**
 * Every API base URL the app can use (#132): the primary `EXPO_PUBLIC_API_URL`, followed by the
 * optional fallbacks from `EXPO_PUBLIC_API_URL_ALT` (comma-separated — e.g. the same PC on the
 * other Wi-Fi network). `api-client` tries the next one when a host is unreachable, so one APK
 * keeps working across networks.
 */
export function getApiBaseUrls(): string[] {
  const explicit = process.env.EXPO_PUBLIC_API_URL?.trim();
  const primary = explicit ? normalizeBaseUrl(explicit) : getApiBaseUrl();
  const alternates = (process.env.EXPO_PUBLIC_API_URL_ALT ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map(normalizeBaseUrl);
  return Array.from(new Set([primary, ...alternates].filter(Boolean)));
}

export function getEnvAccessToken(): string | null {
  return process.env.EXPO_PUBLIC_ACCESS_TOKEN?.trim() || null;
}

/** Dev sign-in email. Always null in release bundles (`__DEV__` is false), so dev sign-in is never active there. */
export function getEnvDevEmail(): string | null {
  if (!__DEV__) return null;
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
