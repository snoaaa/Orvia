import { fetchOfflineEstimate } from "./offline-api";
import type { OfflineService } from "./offline-service.types";

export { fetchOfflineEstimate };

const UNSUPPORTED = "Offline downloads are only available in the mobile app.";

/**
 * Expo web: a browser cannot keep downloaded files, so nothing is downloaded. The offline screen still shows
 * the sizes (from the API) with its switches disabled.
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
  async resume() {
    throw new Error(UNSUPPORTED);
  },
  async cancel() {},
  stopAll() {},
  async remove() {},
  async removeDocument() {},
  async syncAll() {},
  async findLocalCopy() {
    return null;
  },
};
