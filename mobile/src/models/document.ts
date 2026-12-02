/** Processing status of a document version (spec §3.1). */
export type DocumentProcessingState =
  | "pending"
  | "ocr"
  | "segmentation"
  | "indexing"
  | "available"
  | "error";

/** Statuses after which a version no longer changes by itself. */
export function isFinalProcessingState(status: DocumentProcessingState): boolean {
  return status === "available" || status === "error";
}

/**
 * Current version of a document as returned by `GET /documents`. `statusError`
 * is only sent to document managers; readers only ever get `available` versions.
 */
export interface DocumentVersionSummary {
  id: string;
  versionNo: number;
  mimeType: string;
  pageCount?: number;
  status: DocumentProcessingState;
  statusError?: string | null;
  statusChangedAt?: string;
  createdAt?: string;
}

export interface DocumentItem {
  id: string;
  spaceId: string;
  title: string;
  author?: string | null;
  /** Comma-separated tags, as sent by the API. */
  tags?: string;
  currentVersion?: DocumentVersionSummary | null;
  isOffline?: boolean;
  localUri?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

/** Paginated list envelope returned by `GET /documents`. */
export interface PaginatedDocuments {
  data: DocumentItem[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export interface ListDocumentsParams {
  spaceId?: string;
  page?: number;
  limit?: number;
}

/** A file (PDF or photo) chosen by the user, before it is sent to the API. */
export interface PickedFile {
  uri: string;
  name: string;
  mimeType: string;
  size?: number;
  /** Browser `File` (web only); native uploads read from `uri`. */
  file?: Blob;
}

/** Largest file accepted by the PDF and image upload endpoints. */
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

/** Optional metadata accepted by the upload endpoints. */
export interface UploadMetadata {
  title?: string;
  author?: string;
  tags?: string[];
}

/** Document created by an upload (the API starts it as `pending`). */
export interface UploadedDocument {
  id: string;
  spaceId?: string;
  title?: string;
}
