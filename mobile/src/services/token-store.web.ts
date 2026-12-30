import type { AuthenticatedUser } from "@/models/auth";
import {
  parseCachedUser,
  parseStoredTokens,
  serializeCachedUser,
  serializeStoredTokens,
  type StoredSessionTokens,
} from "@/utils/auth-helpers";

/**
 * Web preview fallback of the secure token store (#132, #133).
 *
 * expo-secure-store is native-only. The web preview keeps the session **in memory only** —
 * no token is ever written to plain browser storage (localStorage/sessionStorage). Reloading
 * the web preview therefore simply asks for sign-in again; the mobile app uses the OS keystore.
 */

let memoryTokens: string | null = null;
let memoryDeviceId: string | null = null;
let memoryCachedUser: string | null = null;

export async function loadStoredTokens(): Promise<StoredSessionTokens> {
  return parseStoredTokens(memoryTokens);
}

export async function saveStoredTokens(tokens: StoredSessionTokens): Promise<void> {
  memoryTokens = serializeStoredTokens(tokens);
}

export async function loadCachedUser(): Promise<AuthenticatedUser | null> {
  return parseCachedUser(memoryCachedUser) as unknown as AuthenticatedUser | null;
}

export async function saveCachedUser(user: AuthenticatedUser | null): Promise<void> {
  memoryCachedUser = serializeCachedUser(user);
}

export async function loadDeviceId(): Promise<string | null> {
  return memoryDeviceId;
}

export async function saveDeviceId(deviceId: string): Promise<void> {
  memoryDeviceId = deviceId;
}
