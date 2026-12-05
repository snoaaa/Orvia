export type DocumentProcessingState =
  | "pending"
  | "ocr"
  | "segmentation"
  | "indexing"
  | "available"
  | "error";

export interface DocumentVersionSummary {
  id: string;
  documentId?: string;
  versionNumber?: number;
  versionNo?: number;
  mimeType: string;
  fileSizeBytes?: number;
  pageCount?: number;
  status: DocumentProcessingState | string;
  statusError?: string | null;
  errorReason?: string | null;
  createdAt: string;
  updatedAt?: string;
}

export interface DocumentItem {
  id: string;
  spaceId: string;
  title: string;
  author?: string | null;
  tags?: string[] | string;
  currentVersion?: DocumentVersionSummary | null;
  isOffline?: boolean;
  localUri?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

/**
 * Fractional coordinates on a page or image from its top-left corner (`0..1`),
 * matching `CitationZoneEntity` on the backend (#119).
 */
export interface CitationZone {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type DocumentViewerSourceKind = "pdf" | "image";

export type DocumentViewerStatus =
  | "loading"
  | "ready"
  | "forbidden"
  | "not_found"
  | "unauthorized"
  | "unsupported"
  | "error";

export type DocumentViewerErrorCode = Exclude<
  DocumentViewerStatus,
  "loading" | "ready"
>;

export type DocumentTypeFilter = "all" | "pdf" | "image";

export interface ListDocumentsQuery {
  page?: number;
  limit?: number;
  spaceId?: string;
  q?: string;
  type?: "pdf" | "image" | "office" | "text";
  status?: DocumentProcessingState;
}

export interface PaginatedDocuments {
  data: DocumentItem[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export type DocumentListStatus =
  | "loading"
  | "ready"
  | "forbidden"
  | "unauthorized"
  | "error";

export interface DocumentViewerParams {
  id: string;
  version?: string;
  versionNo?: string;
  available?: string;
  page?: string;
  pageOrImageId?: string;
  zone?: string;
  title?: string;
  excerpt?: string;
  marker?: string;
}

export interface DocumentViewerPayload {
  id: string;
  title: string;
  author?: string | null;
  versionRef: string;
  versionNumber?: number;
  mimeType: string;
  pageCount?: number;
  sourceKind: DocumentViewerSourceKind;
  /** Base64 PDF payload for native WebView or Uint8Array on Web. */
  pdfBase64?: string;
  pdfBytes?: Uint8Array;
  /** Authorized image URI (local file/data URI on native, blob URI on web). */
  imageUri?: string;
  imageHeaders?: Record<string, string>;
  /** Cleanup callback for temporary local cache files or object URLs. */
  dispose?: () => void;
}
