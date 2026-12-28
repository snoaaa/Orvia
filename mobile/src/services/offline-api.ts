import type { OfflineEstimate } from "@/utils/offline-download";
import { apiClient } from "./api";

/**
 * `GET /documents/offline-estimate` (#287): the real size of what the user could keep offline. Without a
 * space it returns the totals per space; with `spaceId` it also lists that space's documents (the version to
 * download and its size).
 */
export async function fetchOfflineEstimate(spaceId?: string, signal?: AbortSignal): Promise<OfflineEstimate> {
  const path = spaceId
    ? `/documents/offline-estimate?spaceId=${encodeURIComponent(spaceId)}`
    : "/documents/offline-estimate";
  return apiClient.get<OfflineEstimate>(path, { signal });
}
