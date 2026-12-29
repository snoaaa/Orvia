import type { LocalOfflineDocument } from "@/utils/offline-download";
import type { OfflineSpaceRecord } from "./storage";

/** A space the user can keep offline. */
export interface OfflineSpaceTarget {
  spaceId: string;
  spaceName: string;
}

/**
 * Downloads of spaces for offline use (#287). The native implementation is `offline-service.ts`; on Expo web
 * `offline-service.web.ts` has the same shape with `isSupported: false` because a browser cannot keep files.
 */
export interface OfflineService {
  readonly isSupported: boolean;
  /** True when this space currently has an in-memory download run (downloading, queued, or paused). */
  isRunning(spaceId: string): boolean;
  /** Called with the new record on every state or progress change. Returns the unsubscribe function. */
  subscribe(listener: (userId: string, record: OfflineSpaceRecord) => void): () => void;
  /** Free internal storage in bytes, null when unknown. */
  getFreeDiskSpace(): number | null;
  /** Starts (or restarts) downloading a space: checks free space first, then fetches documents one at a time. */
  start(userId: string, space: OfflineSpaceTarget): Promise<void>;
  /** Pauses the download in progress; the file being fetched resumes where it stopped. */
  pause(spaceId: string): Promise<void>;
  /** Continues a paused download, or restarts one that stopped (the finished documents are kept). */
  resume(userId: string, space: OfflineSpaceTarget): Promise<void>;
  /** Stops the download and removes everything stored for the space. */
  cancel(userId: string, spaceId: string): Promise<void>;
  /** Stops every download in progress (sign-out): nothing is written after the data was wiped. */
  stopAll(): void;
  /** Deletes the files and rows of the space. */
  remove(userId: string, spaceId: string): Promise<void>;
  /** Deletes the downloaded file of one document and flags its cited passages unavailable (#291). */
  removeDocument(userId: string, documentId: string): Promise<void>;
  /**
   * Brings the downloaded spaces up to date while online: new versions are fetched, documents the user can no
   * longer read or that are no longer available are removed. Network errors leave everything as it is.
   */
  syncAll(userId: string): Promise<void>;
  /** The stored copy of a document when its file is still on the device and matches the requested version. */
  findLocalCopy(
    userId: string,
    documentId: string,
    versionRef?: string | null,
  ): Promise<LocalOfflineDocument | null>;
}
