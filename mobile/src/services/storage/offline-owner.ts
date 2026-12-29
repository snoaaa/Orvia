/**
 * Id of the signed-in user, set by the session provider. Offline cache reads and writes are skipped while it
 * is null, so nothing is ever stored without an owner (#286).
 */
let currentOwnerId: string | null = null;

export function setOfflineOwner(userId: string | null): void {
  currentOwnerId = userId;
}

export function getOfflineOwner(): string | null {
  return currentOwnerId;
}
