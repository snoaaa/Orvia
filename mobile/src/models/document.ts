export type DocumentProcessingState =
  | "pending"
  | "ocr"
  | "segmentation"
  | "indexing"
  | "available"
  | "error";

export interface DocumentVersionSummary {
  id: string;
  versionNumber: number;
  mimeType: string;
  fileSizeBytes?: number;
  status: DocumentProcessingState;
  errorReason?: string | null;
  createdAt: string;
}

export interface DocumentItem {
  id: string;
  spaceId: string;
  title: string;
  author?: string | null;
  tags?: string[];
  currentVersion?: DocumentVersionSummary | null;
  isOffline?: boolean;
  localUri?: string | null;
  updatedAt?: string;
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
