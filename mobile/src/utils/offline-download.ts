/**
 * Pure helpers for downloading spaces for offline use (#287). No Expo import, so they run under `node --test`.
 * Shapes match `GET /documents/offline-estimate`.
 */

export interface OfflineEstimateDocument {
  documentId: string;
  spaceId: string;
  title: string;
  versionId: string;
  versionNo: number;
  mimeType: string;
  /** Real size in storage, null when the server could not measure it. */
  sizeBytes: number | null;
}

export interface OfflineEstimateSpace {
  spaceId: string;
  spaceName: string;
  documentCount: number;
  totalBytes: number;
  unknownSizeCount: number;
  /** The same numbers for PDF and image files only: what the app keeps offline. */
  viewableCount: number;
  viewableBytes: number;
  viewableUnknownSizeCount: number;
}

export interface OfflineEstimate {
  spaces: OfflineEstimateSpace[];
  documents: OfflineEstimateDocument[];
  truncated: boolean;
}

/** A document already stored on the device. */
export interface LocalOfflineDocument {
  documentId: string;
  spaceId: string;
  title: string;
  versionId: string;
  versionNo: number | null;
  mimeType: string;
  sizeBytes: number | null;
  localUri: string;
}

export type OfflineSpaceState = "off" | "downloading" | "paused" | "ready" | "error";

/** Only what the viewer can open is kept offline (PDF and images), so the size shown is the size downloaded. */
export function isOfflineViewable(mimeType: string): boolean {
  const normalized = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  // Same rule as detectDocumentSourceKind in document-citation.ts (kept here so this file has no imports).
  return normalized === "application/pdf" || normalized.endsWith("/pdf") || normalized.startsWith("image/");
}

const EXTENSIONS: Record<string, string> = {
  "application/pdf": "pdf",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/bmp": "bmp",
  "image/heic": "heic",
  "image/heif": "heic",
};

/** Documents and byte total of what would really be downloaded for a space. */
export function summarizeDownloadable(documents: readonly OfflineEstimateDocument[]): {
  documentCount: number;
  totalBytes: number;
  unknownSizeCount: number;
} {
  let totalBytes = 0;
  let unknownSizeCount = 0;
  let documentCount = 0;
  for (const doc of documents) {
    if (!isOfflineViewable(doc.mimeType)) continue;
    documentCount += 1;
    if (doc.sizeBytes === null) unknownSizeCount += 1;
    else totalBytes += doc.sizeBytes;
  }
  return { documentCount, totalBytes, unknownSizeCount };
}

const BYTE_UNITS = { en: ["B", "KB", "MB", "GB", "TB"], fr: ["o", "Ko", "Mo", "Go", "To"] } as const;

/** "1.50 KB" in English, "1,50 Ko" in French. */
export function formatBytes(bytes: number, locale: "fr" | "en" = "en"): string {
  const units = BYTE_UNITS[locale];
  if (!Number.isFinite(bytes) || bytes <= 0) return `0 ${units[0]}`;
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = unit === 0 || value >= 100 ? 0 : value >= 10 ? 1 : 2;
  const number = value.toFixed(digits);
  return `${locale === "fr" ? number.replace(".", ",") : number} ${units[unit]}`;
}

const SAFETY_MARGIN_BYTES = 20 * 1024 * 1024;

/** Free space needed to download `bytes`: the files plus a margin so the phone is not left at zero. */
export function requiredFreeBytes(bytes: number): number {
  return Math.ceil(Math.max(0, bytes) * 1.05) + SAFETY_MARGIN_BYTES;
}

export function hasEnoughDiskSpace(requiredBytes: number, availableBytes: number): boolean {
  return availableBytes >= requiredFreeBytes(requiredBytes);
}

/** 0..1, never above 1, 0 when the total is unknown. */
export function progressFraction(doneBytes: number, totalBytes: number): number {
  if (!(totalBytes > 0)) return 0;
  return Math.min(1, Math.max(0, doneBytes / totalBytes));
}

export interface SpaceSyncPlan {
  /** Documents to fetch: new, or whose available version changed. */
  toDownload: OfflineEstimateDocument[];
  /** On the device but no longer readable or available: remove right away. */
  gone: LocalOfflineDocument[];
  /** On the device with an older version: remove once the new one is stored. */
  replaced: LocalOfflineDocument[];
  /** Already up to date. */
  upToDate: number;
}

/** Compares what the server offers now with what is stored, by document and version id. */
export function planSpaceSync(
  remote: readonly OfflineEstimateDocument[],
  local: readonly LocalOfflineDocument[],
): SpaceSyncPlan {
  const wanted = remote.filter((doc) => isOfflineViewable(doc.mimeType));
  const remoteById = new Map(wanted.map((doc) => [doc.documentId, doc]));
  const localById = new Map(local.map((doc) => [doc.documentId, doc]));

  const toDownload = wanted.filter((doc) => localById.get(doc.documentId)?.versionId !== doc.versionId);
  const gone = local.filter((doc) => !remoteById.has(doc.documentId));
  const replaced = local.filter((doc) => {
    const current = remoteById.get(doc.documentId);
    return current !== undefined && current.versionId !== doc.versionId;
  });
  return { toDownload, gone, replaced, upToDate: wanted.length - toDownload.length };
}

/** File name inside the space folder: the ids keep it unique and safe, the extension helps the viewer. */
export function offlineFileName(documentId: string, versionId: string, mimeType: string): string {
  const safe = (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, "_");
  return `${safe(documentId)}-${safe(versionId)}.${EXTENSIONS[mimeType.split(";")[0]?.trim().toLowerCase() ?? ""] ?? "bin"}`;
}

/** True when a stored copy is the version the caller asks for ("latest" or no ref means any stored one). */
export function isLocalCopyForVersion(
  local: Pick<LocalOfflineDocument, "versionId" | "versionNo">,
  requestedVersionRef?: string | null,
): boolean {
  const ref = requestedVersionRef?.trim();
  if (!ref || ref === "latest") return true;
  return ref === local.versionId || (local.versionNo !== null && ref === String(local.versionNo));
}

export type OfflineDownloadErrorKind =
  | "storage_full"
  | "network"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "unknown";

const STORAGE_FULL_PATTERN = /ENOSPC|no space left|not enough (?:free )?(?:disk |storage )?space|disk (?:is )?full|storage (?:is )?full/i;

export function isStorageFullError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  const code = (err as { code?: unknown } | null)?.code;
  return STORAGE_FULL_PATTERN.test(message) || (typeof code === "string" && STORAGE_FULL_PATTERN.test(code));
}

/** Maps a download failure to what the screen should say. Storage full is checked first. */
export function classifyOfflineDownloadError(err: unknown): OfflineDownloadErrorKind {
  if (isStorageFullError(err)) return "storage_full";
  const status = (err as { status?: unknown } | null)?.status;
  const message = err instanceof Error ? err.message : "";
  const match = typeof status === "number" && status > 0 ? status : Number(message.match(/\b(401|403|404)\b/)?.[1] ?? 0);
  if (match === 401) return "unauthorized";
  if (match === 403) return "forbidden";
  if (match === 404) return "not_found";
  if ((err as { isNetworkError?: unknown } | null)?.isNetworkError === true) return "network";
  if (
    /network|timed? ?out|failed to connect|could not connect|unable to resolve|connection (?:reset|aborted|refused|lost|closed)|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|EAI_AGAIN|socket|unreachable|offline/i.test(
      message,
    )
  ) {
    return "network";
  }
  return "unknown";
}

/**
 * Normalizes an interrupted `"downloading"` record left on disk (for instance after
 * the app was killed) into `"paused"` when no active download exists in memory.
 */
export function reconcileOfflineSpaceRecord<T extends { state: OfflineSpaceState }>(
  record: T,
  isActiveInMemory: boolean,
): T {
  if (record.state === "downloading" && !isActiveInMemory) {
    return { ...record, state: "paused" };
  }
  return record;
}
