import {
  EMPTY_STORED_TOKENS,
  parseStoredTokens,
  serializeStoredTokens,
  type StoredSessionTokens,
} from "@/utils/auth-helpers";
import * as SecureStore from "expo-secure-store";

/**
 * Secure storage for the Orvia session (#132, #133).
 *
 * Both tokens (access + rotating refresh) and the access-token deadline are kept in the
 * OS keystore/Keychain via expo-secure-store — **never** in plain storage (SQLite, AsyncStorage,
 * files). Android / iOS only; the web preview resolves `token-store.web.ts` (memory-only).
 */

const SESSION_KEY = "orvia.session";
/** Single-token entry written by the first #132 build — migrated into SESSION_KEY on read. */
const LEGACY_REFRESH_TOKEN_KEY = "orvia.refreshToken";
const DEVICE_ID_KEY = "orvia.deviceId";

export async function loadStoredTokens(): Promise<StoredSessionTokens> {
  try {
    const raw = await SecureStore.getItemAsync(SESSION_KEY);
    const parsed = parseStoredTokens(raw);
    if (parsed.refreshToken || parsed.accessToken) return parsed;

    // Migrate the previous build's refresh-token-only entry (one-time).
    const legacy = await SecureStore.getItemAsync(LEGACY_REFRESH_TOKEN_KEY);
    if (legacy) {
      return { ...EMPTY_STORED_TOKENS, refreshToken: legacy };
    }
    return parsed;
  } catch {
    return { ...EMPTY_STORED_TOKENS };
  }
}

export async function saveStoredTokens(tokens: StoredSessionTokens): Promise<void> {
  try {
    const serialized = serializeStoredTokens(tokens);
    if (serialized) {
      await SecureStore.setItemAsync(SESSION_KEY, serialized);
    } else {
      await SecureStore.deleteItemAsync(SESSION_KEY);
    }
    // The old entry is no longer needed once the session blob is written (or cleared).
    await SecureStore.deleteItemAsync(LEGACY_REFRESH_TOKEN_KEY).catch(() => {});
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
