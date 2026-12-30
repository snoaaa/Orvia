import { fetchOfflineEstimate } from "./offline-api";
import type { OfflineService } from "./offline-service.types";
import { getOfflineOwner, localStorage } from "./storage";

export { fetchOfflineEstimate };

const UNSUPPORTED = "Offline downloads are only available in the mobile app.";

/**
 * Expo web: a browser cannot keep downloaded files, so nothing is downloaded. The offline screen still shows
 * the sizes (from the API) with its switches disabled, while sync removals still update cached metadata and
 * cited-passage availability.
 */
export const offlineService: OfflineService = {
  isSupported: false,
  isRunning: () => false,
  subscribe: () => () => {},
  getFreeDiskSpace: () => null,
  async start() {
    throw new Error(UNSUPPORTED);
  },
  async pause() {},
  async resume() {},
  async cancel() {},
  stopAll() {},
  async remove(userId, spaceId) {
    await localStorage.deleteOfflineSpace(userId, spaceId).catch(() => {});
  },
  async removeDocument(userId, documentId) {
    if (getOfflineOwner() !== userId) return;
    await localStorage.deleteOfflineDocument(userId, documentId).catch(() => {});
    await localStorage.markDocumentReferencesUnavailable(userId, documentId).catch(() => {});
  },
  async syncAll() {},
  async findLocalCopy() {
    return null;
  },
};
