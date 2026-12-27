/**
 * Web fallback of the secure token store (#132). expo-secure-store is native-only; the web
 * preview keeps the session in the browser's localStorage (the mobile app uses the OS keystore).
 */

const REFRESH_TOKEN_KEY = "orvia.refreshToken";
const DEVICE_ID_KEY = "orvia.deviceId";

function read(key: string): string | null {
  try {
    return typeof window !== "undefined" ? window.localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function write(key: string, value: string | null): void {
  try {
    if (typeof window === "undefined") return;
    if (value === null) {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, value);
    }
  } catch {
    // Storage unavailable (private mode): the session stays in memory for this run.
  }
}

export async function loadRefreshToken(): Promise<string | null> {
  return read(REFRESH_TOKEN_KEY);
}

export async function saveRefreshToken(token: string | null): Promise<void> {
  write(REFRESH_TOKEN_KEY, token);
}

export async function loadDeviceId(): Promise<string | null> {
  return read(DEVICE_ID_KEY);
}

export async function saveDeviceId(deviceId: string): Promise<void> {
  write(DEVICE_ID_KEY, deviceId);
}
