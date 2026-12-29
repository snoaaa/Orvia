import { loadDeviceId, saveDeviceId } from "./token-store";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function generateUuid(): string {
  const cryptoApi = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (typeof cryptoApi?.randomUUID === "function") {
    return cryptoApi.randomUUID();
  }
  // Fallback for runtimes without crypto.randomUUID: RFC 4122 v4 shape.
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (char) => {
    const random = (Math.random() * 16) | 0;
    const value = char === "x" ? random : (random & 0x3) | 0x8;
    return value.toString(16);
  });
}

/**
 * Stable per-install identifier sent as `deviceId` with `POST /auth/google` (#132), so the
 * backend can bind and list the session's device (POST /auth/google, GET /auth/sessions).
 */
let cachedDeviceId: string | null = null;

export async function getOrCreateDeviceId(): Promise<string> {
  if (cachedDeviceId) return cachedDeviceId;

  const stored = await loadDeviceId();
  if (stored && UUID_PATTERN.test(stored)) {
    cachedDeviceId = stored;
    return stored;
  }

  const created = generateUuid();
  await saveDeviceId(created);
  cachedDeviceId = created;
  return created;
}
