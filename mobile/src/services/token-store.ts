import * as SecureStore from "expo-secure-store";

/**
 * Secure storage for the Orvia session credentials (#132). The refresh token (30-day rotating
 * session) and the per-install device id live in the OS keystore/Keychain via expo-secure-store;
 * the short-lived access token stays in memory only (api-client).
 */

const REFRESH_TOKEN_KEY = "orvia.refreshToken";
const DEVICE_ID_KEY = "orvia.deviceId";

export async function loadRefreshToken(): Promise<string | null> {
  try {
    return await SecureStore.getItemAsync(REFRESH_TOKEN_KEY);
  } catch {
    return null;
  }
}

export async function saveRefreshToken(token: string | null): Promise<void> {
  try {
    if (token) {
      await SecureStore.setItemAsync(REFRESH_TOKEN_KEY, token);
    } else {
      await SecureStore.deleteItemAsync(REFRESH_TOKEN_KEY);
    }
  } catch {
    // Storage failure: the session still works in memory for this run.
  }
}

export async function loadDeviceId(): Promise<string | null> {
  try {
    return await SecureStore.getItemAsync(DEVICE_ID_KEY);
  } catch {
    return null;
  }
}

export async function saveDeviceId(deviceId: string): Promise<void> {
  try {
    await SecureStore.setItemAsync(DEVICE_ID_KEY, deviceId);
  } catch {
    // Non-fatal: the id is regenerated on the next start.
  }
}
