/** One document a reader can keep offline: its latest available version and the real size of its file (#287). */
export interface OfflineEstimateDocument {
  documentId: string;
  spaceId: string;
  spaceName: string;
  title: string;
  versionId: string;
  versionNo: number;
  mimeType: string;
  /** Bytes in storage, or null when the file could not be measured. */
  sizeBytes: number | null;
}

export interface OfflineEstimateSpaceTotal {
  spaceId: string;
  spaceName: string;
  documentCount: number;
  /** Sum of the known sizes only. */
  totalBytes: number;
  /** Documents whose size could not be measured, so the total is a lower bound when above 0. */
  unknownSizeCount: number;
  /** The same three numbers for PDF and image files only: what the mobile viewer opens and the app downloads. */
  viewableCount: number;
  viewableBytes: number;
  viewableUnknownSizeCount: number;
}

/** Formats the mobile viewer can open (PDF and images); the app keeps only these offline. */
export function isMobileViewableMime(mimeType: string): boolean {
  const normalized = mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
  return normalized === 'application/pdf' || normalized.endsWith('/pdf') || normalized.startsWith('image/');
}

/** Most documents measured in one call: keeps the request bounded, the answer says when it was cut. */
export const MAX_OFFLINE_ESTIMATE_DOCUMENTS = 1000;
/** Storage stats run this many at a time. */
export const OFFLINE_ESTIMATE_CONCURRENCY = 8;

/** Runs `task` over `items` with at most `limit` in flight, keeping the order of the results. */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = Array.from<R>({ length: items.length });
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await task(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

/** Per-space totals, sorted by space name then id. */
export function summarizeOfflineEstimate(documents: readonly OfflineEstimateDocument[]): OfflineEstimateSpaceTotal[] {
  const bySpace = new Map<string, OfflineEstimateSpaceTotal>();
  for (const doc of documents) {
    const total = bySpace.get(doc.spaceId) ?? {
      spaceId: doc.spaceId,
      spaceName: doc.spaceName,
      documentCount: 0,
      totalBytes: 0,
      unknownSizeCount: 0,
      viewableCount: 0,
      viewableBytes: 0,
      viewableUnknownSizeCount: 0,
    };
    const viewable = isMobileViewableMime(doc.mimeType);
    total.documentCount += 1;
    if (viewable) total.viewableCount += 1;
    if (doc.sizeBytes === null) {
      total.unknownSizeCount += 1;
      if (viewable) total.viewableUnknownSizeCount += 1;
    } else {
      total.totalBytes += doc.sizeBytes;
      if (viewable) total.viewableBytes += doc.sizeBytes;
    }
    bySpace.set(doc.spaceId, total);
  }
  return [...bySpace.values()].sort((a, b) => a.spaceName.localeCompare(b.spaceName) || a.spaceId.localeCompare(b.spaceId));
}
