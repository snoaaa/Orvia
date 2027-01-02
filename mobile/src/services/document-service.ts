import type {
  DocumentItem,
  DocumentViewerErrorCode,
  DocumentViewerPayload,
  ListDocumentsQuery,
  PaginatedDocuments,
  PickedFile,
  UploadedDocument,
  UploadMetadata,
} from "@/models/document";
import {
  detectDocumentSourceKind,
  detectViewableMimeFromBytes,
  extensionForMime,
  isKnownNonViewableBytes,
} from "@/utils/document-citation";
import { classifyOfflineDownloadError, type LocalOfflineDocument } from "@/utils/offline-download";
import { withTokenRetry } from "@/utils/viewer-errors";
import { File, FileMode, Paths } from "expo-file-system";
import { Platform } from "react-native";
import {
  ApiError,
  apiClient,
  getAccessToken,
  getCurrentBaseUrl,
  notifyUnauthorized,
  type UploadProgress,
} from "./api";
import { offlineService } from "./offline-service";
import { getOfflineOwner } from "./storage";

export type { DocumentViewerErrorCode } from "@/models/document";

export class DocumentViewerError extends Error {
  readonly code: DocumentViewerErrorCode;
  readonly status?: number;

  constructor(code: DocumentViewerErrorCode, message: string, status?: number) {
    super(message);
    this.name = "DocumentViewerError";
    this.code = code;
    this.status = status;
  }
}

const MAX_QUERY_LENGTH = 200;

function mapHttpStatusToError(status: number, fallbackMessage: string): DocumentViewerError {
  if (status === 401) {
    notifyUnauthorized(status, fallbackMessage);
    return new DocumentViewerError("unauthorized", fallbackMessage, status);
  }
  if (status === 403) {
    return new DocumentViewerError("forbidden", fallbackMessage, status);
  }
  if (status === 404 || status === 400) {
    return new DocumentViewerError("not_found", fallbackMessage, status);
  }
  return new DocumentViewerError("error", fallbackMessage, status);
}

function mapUnknownError(err: unknown): DocumentViewerError {
  if (err instanceof DocumentViewerError) return err;
  if (err instanceof ApiError) {
    if (err.isNetworkError || err.status === 0) {
      return new DocumentViewerError("error", err.message);
    }
    return mapHttpStatusToError(err.status, err.message);
  }
  if (err instanceof Error) {
    const statusMatch =
      err.message.match(/(?:status[:\s]+|HTTP\/\S+\s+)(400|401|403|404)\b/i) ??
      err.message.match(/\b(400|401|403|404)\b/);
    if (statusMatch) {
      return mapHttpStatusToError(Number(statusMatch[1]), err.message);
    }
    return new DocumentViewerError("error", err.message);
  }
  return new DocumentViewerError("error", "Unable to load document");
}

function buildStreamUrl(documentId: string, versionRef?: string): string {
  // The address that answered last, so the file comes from the same server as its metadata.
  const baseUrl = getCurrentBaseUrl();
  const safeId = encodeURIComponent(documentId);
  const trimmedVersion = versionRef?.trim();
  if (trimmedVersion && trimmedVersion !== "latest") {
    return `${baseUrl}/documents/${safeId}/versions/${encodeURIComponent(trimmedVersion)}/stream`;
  }
  return `${baseUrl}/documents/${safeId}/stream`;
}

function resolveRequestedVersionNumber(
  doc: DocumentItem | null,
  trimmedVersion: string | undefined,
  versionNoHint?: number,
): number | undefined {
  if (!trimmedVersion || trimmedVersion === "latest") {
    return doc?.currentVersion?.versionNo ?? doc?.currentVersion?.versionNumber;
  }
  if (versionNoHint !== undefined && Number.isFinite(versionNoHint) && versionNoHint >= 1) {
    return versionNoHint;
  }
  if (/^\d+$/.test(trimmedVersion)) {
    return Number(trimmedVersion);
  }
  if (doc?.currentVersion?.id === trimmedVersion) {
    return doc.currentVersion.versionNo ?? doc.currentVersion.versionNumber;
  }
  return undefined;
}

function doesCurrentVersionMatch(
  doc: DocumentItem | null,
  trimmedVersion: string | undefined,
): boolean {
  const cur = doc?.currentVersion;
  if (!cur) return false;
  if (!trimmedVersion || trimmedVersion === "latest") return true;
  return (
    cur.id === trimmedVersion ||
    String(cur.versionNo) === trimmedVersion ||
    String(cur.versionNumber) === trimmedVersion
  );
}

function buildUploadForm(file: PickedFile, metadata: UploadMetadata): FormData {
  const form = new FormData();
  if (file.file) {
    // Web: send the browser File itself.
    form.append("file", file.file, file.name);
  } else {
    // React Native: FormData reads the file from its uri.
    form.append("file", {
      uri: file.uri,
      name: file.name,
      type: file.mimeType,
    } as unknown as Blob);
  }
  if (metadata.title) form.append("title", metadata.title);
  if (metadata.author) form.append("author", metadata.author);
  if (metadata.tags?.length) form.append("tags", metadata.tags.join(","));
  return form;
}

export interface UploadOptions {
  metadata?: UploadMetadata;
  onProgress?: (progress: UploadProgress) => void;
  signal?: AbortSignal;
}

function uploadTo(
  endpoint: "upload" | "upload-image",
  spaceId: string,
  file: PickedFile,
  options: UploadOptions,
): Promise<UploadedDocument> {
  return apiClient.upload<UploadedDocument>(
    `/documents/spaces/${encodeURIComponent(spaceId)}/${endpoint}`,
    buildUploadForm(file, options.metadata ?? {}),
    { onProgress: options.onProgress, signal: options.signal },
  );
}

export const documentService = {
  /**
   * Uploads one PDF into a space (`POST /documents/spaces/:spaceId/upload`,
   * `documents:manage`). Errors 400/403/409/413 carry the API message.
   */
  uploadPdf(
    spaceId: string,
    file: PickedFile,
    options: UploadOptions = {},
  ): Promise<UploadedDocument> {
    return uploadTo("upload", spaceId, file, options);
  },

  /**
   * Uploads one photo (JPEG, PNG or HEIC) into a space
   * (`POST /documents/spaces/:spaceId/upload-image`, `documents:manage`).
   * The API queues OCR. Errors 400/403/409/413 carry the API message.
   */
  uploadImage(
    spaceId: string,
    file: PickedFile,
    options: UploadOptions = {},
  ): Promise<UploadedDocument> {
    return uploadTo("upload-image", spaceId, file, options);
  },

  /**
   * Queues the current version of a failed document again (`POST /documents/:id/retry`, `documents:manage`).
   * 409: it is no longer in error.
   */
  async retryProcessing(documentId: string): Promise<void> {
    await apiClient.post<unknown>(`/documents/${encodeURIComponent(documentId)}/retry`);
  },

  async listDocuments(
    query: ListDocumentsQuery = {},
    options: { signal?: AbortSignal } = {},
  ): Promise<PaginatedDocuments> {
    const searchParams = new URLSearchParams();
    if (query.page && query.page >= 1) searchParams.set("page", String(query.page));
    if (query.limit && query.limit >= 1) searchParams.set("limit", String(query.limit));
    if (query.spaceId?.trim()) searchParams.set("spaceId", query.spaceId.trim());
    const trimmedQuery = query.q?.trim().slice(0, MAX_QUERY_LENGTH);
    if (trimmedQuery) searchParams.set("q", trimmedQuery);
    if (query.type) searchParams.set("type", query.type);
    if (query.status) searchParams.set("status", query.status);

    const qs = searchParams.toString();
    const path = qs ? `/documents?${qs}` : "/documents";
    try {
      return await apiClient.get<PaginatedDocuments>(path, { signal: options.signal });
    } catch (err) {
      throw mapUnknownError(err);
    }
  },

  async fetchDocumentMetadata(documentId: string): Promise<DocumentItem> {
    try {
      return await apiClient.get<DocumentItem>(
        `/documents/${encodeURIComponent(documentId)}`,
      );
    } catch (err) {
      throw mapUnknownError(err);
    }
  },

  async loadDocumentForViewer(options: {
    documentId: string;
    versionRef?: string;
    versionNoHint?: number;
    fallbackTitle?: string;
    signal?: AbortSignal;
  }): Promise<DocumentViewerPayload> {
    const cleanId = options.documentId.trim();
    if (!cleanId) {
      throw new DocumentViewerError("not_found", "Missing document identifier", 404);
    }

    const trimmedVersion = options.versionRef?.trim();
    const hasExplicitVersion = Boolean(trimmedVersion && trimmedVersion !== "latest");

    // Fetch document metadata first; if `GET /documents/:id` returns 403 while an explicit cited
    // version was requested, continue to `/versions/:version/stream` where citation-level
    // conversation authorization is checked by the backend (#104).
    // #287: a copy downloaded for offline use is opened when the network is down. Online, the server is
    // still the source of truth, so a changed or revoked document is never shown from a stale copy.
    const findLocalCopy = async (): Promise<LocalOfflineDocument | null> => {
      const userId = getOfflineOwner();
      if (!userId || Platform.OS === "web") return null;
      return offlineService.findLocalCopy(userId, cleanId, trimmedVersion).catch(() => null);
    };
    let localCopy: LocalOfflineDocument | null = null;

    let doc: DocumentItem | null = null;
    try {
      doc = await this.fetchDocumentMetadata(cleanId);
    } catch (err) {
      const mapped = mapUnknownError(err);
      const offline = err instanceof ApiError && (err.isNetworkError || err.status === 0);
      if (offline && (localCopy = await findLocalCopy())) {
        doc = {
          id: localCopy.documentId,
          spaceId: localCopy.spaceId,
          title: localCopy.title,
          isOffline: true,
          localUri: localCopy.localUri,
          currentVersion: {
            id: localCopy.versionId,
            versionNo: localCopy.versionNo ?? undefined,
            mimeType: localCopy.mimeType,
            status: "available",
            createdAt: "",
          },
        };
      } else if (mapped.code === "forbidden" && hasExplicitVersion) {
        doc = null;
      } else {
        throw mapped;
      }
    }

    if (options.signal?.aborted) {
      const abortErr = new Error("Aborted");
      abortErr.name = "AbortError";
      throw abortErr;
    }

    const currentMatches = doesCurrentVersionMatch(doc, trimmedVersion);
    const knownVersion = currentMatches ? doc?.currentVersion ?? null : null;
    const declaredMime = knownVersion?.mimeType ?? null;

    if (declaredMime && !detectDocumentSourceKind(declaredMime)) {
      throw new DocumentViewerError("unsupported", `Unsupported MIME type: ${declaredMime}`);
    }

    const resolvedVersionRef = hasExplicitVersion
      ? trimmedVersion!
      : knownVersion?.versionNo !== undefined
        ? String(knownVersion.versionNo)
        : knownVersion?.versionNumber !== undefined
          ? String(knownVersion.versionNumber)
          : "latest";

    const versionNumber = resolveRequestedVersionNumber(
      doc,
      trimmedVersion,
      options.versionNoHint,
    );
    const title = doc?.title || options.fallbackTitle || "Document";
    const author = doc?.author;

    const streamUrl = buildStreamUrl(cleanId, hasExplicitVersion ? resolvedVersionRef : "latest");
    // Built for each attempt, so that a renewed token is used.
    const buildHeaders = (): Record<string, string> => {
      const token = getAccessToken();
      return {
        "Cache-Control": "no-cache",
        Pragma: "no-cache",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      };
    };

    if (Platform.OS === "web") {
      try {
        const res = await fetch(streamUrl, {
          headers: buildHeaders(),
          cache: "no-store",
          signal: options.signal,
        });
        if (!res.ok) {
          throw mapHttpStatusToError(res.status, `Stream returned ${res.status}`);
        }
        const buffer = await res.arrayBuffer();
        const bytes = new Uint8Array(buffer);
        if (bytes.length === 0) {
          throw new DocumentViewerError("unsupported", "Empty document stream");
        }
        const headerMime = res.headers.get("Content-Type")?.split(";")[0]?.trim() || declaredMime;
        const sniffedMime = detectViewableMimeFromBytes(bytes);

        if (sniffedMime === "application/pdf") {
          return {
            id: doc?.id ?? cleanId,
            title,
            author,
            versionRef: resolvedVersionRef,
            versionNumber,
            mimeType: "application/pdf",
            pageCount: knownVersion?.pageCount,
            sourceKind: "pdf",
            pdfBytes: bytes,
          };
        }

        const resolvedImageMime =
          sniffedMime ??
          (headerMime &&
          detectDocumentSourceKind(headerMime) === "image" &&
          !isKnownNonViewableBytes(bytes)
            ? headerMime
            : null);

        if (!resolvedImageMime) {
          throw new DocumentViewerError(
            "unsupported",
            `Unsupported content type: ${headerMime ?? "unknown"}`,
          );
        }

        const blob = new Blob([bytes], { type: resolvedImageMime });
        const objectUrl = URL.createObjectURL(blob);
        return {
          id: doc?.id ?? cleanId,
          title,
          author,
          versionRef: resolvedVersionRef,
          versionNumber,
          mimeType: resolvedImageMime,
          pageCount: knownVersion?.pageCount ?? 1,
          sourceKind: "image",
          imageUri: objectUrl,
          dispose: () => {
            URL.revokeObjectURL(objectUrl);
          },
        };
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") throw err;
        throw mapUnknownError(err);
      }
    }

    const baseName = `orvia-viewer-${cleanId.replace(/[^a-zA-Z0-9_-]/g, "_")}-${Date.now()}`;
    const initialExt = extensionForMime(declaredMime);
    const tempFile = new File(Paths.cache, `${baseName}.${initialExt}`);

    // Copies the offline file to the cache: the code below deletes its working file when done, and the
    // downloaded original must stay.
    const copyOfflineFile = async (copy: LocalOfflineDocument): Promise<File> => {
      await new File(copy.localUri).copy(tempFile, { overwrite: true });
      return tempFile;
    };

    // Once the file is here, a failure is about showing it, not about the connection.
    let received = false;
    try {
      let downloaded: File;
      if (localCopy) {
        downloaded = await copyOfflineFile(localCopy);
      } else {
        try {
          downloaded = await withTokenRetry(
            () =>
              File.downloadFileAsync(streamUrl, tempFile, {
                headers: buildHeaders(),
                idempotent: true,
                signal: options.signal,
              }),
            (err) => classifyOfflineDownloadError(err) === "unauthorized",
            () => apiClient.get("/auth/me"),
          );
        } catch (err) {
          // The connection dropped after the metadata was read: fall back to the stored copy if there is one.
          const fallback = classifyOfflineDownloadError(err) === "network" ? await findLocalCopy() : null;
          if (!fallback) throw err;
          downloaded = await copyOfflineFile(fallback);
        }
      }

      received = true;

      let headerBytes = new Uint8Array(0);
      const fileSize = downloaded.size ?? 0;
      const byteCount = fileSize > 0 ? Math.min(1024, fileSize) : 1024;
      const handle = downloaded.open(FileMode.ReadOnly);
      try {
        headerBytes = await handle.readBytes(byteCount);
      } finally {
        handle.close();
      }

      if (headerBytes.length === 0) {
        try {
          if (downloaded.exists) downloaded.delete();
        } catch {
          // Ignore cleanup errors on empty files.
        }
        throw new DocumentViewerError("unsupported", "Empty document stream");
      }

      const sniffedMime = detectViewableMimeFromBytes(headerBytes);

      if (sniffedMime === "application/pdf") {
        const pdfBase64 = await downloaded.base64();
        try {
          downloaded.delete();
        } catch {
          // Best-effort cleanup once read into memory for PDF.js.
        }
        return {
          id: doc?.id ?? cleanId,
          title,
          author,
          versionRef: resolvedVersionRef,
          versionNumber,
          mimeType: "application/pdf",
          pageCount: knownVersion?.pageCount,
          sourceKind: "pdf",
          pdfBase64,
        };
      }

      const resolvedImageMime =
        sniffedMime ??
        (declaredMime &&
        detectDocumentSourceKind(declaredMime) === "image" &&
        !isKnownNonViewableBytes(headerBytes)
          ? declaredMime
          : null);

      if (!resolvedImageMime) {
        try {
          if (downloaded.exists) downloaded.delete();
        } catch {
          // Ignore cleanup errors on unsupported files.
        }
        throw new DocumentViewerError(
          "unsupported",
          `Unsupported content format: ${declaredMime ?? "unknown"}`,
        );
      }

      const targetExt = extensionForMime(resolvedImageMime);
      if (targetExt !== "bin" && targetExt !== initialExt) {
        try {
          downloaded.rename(`${baseName}.${targetExt}`);
        } catch {
          // Keep original URI if platform rename fails.
        }
      }

      return {
        id: doc?.id ?? cleanId,
        title,
        author,
        versionRef: resolvedVersionRef,
        versionNumber,
        mimeType: resolvedImageMime,
        pageCount: knownVersion?.pageCount ?? 1,
        sourceKind: "image",
        imageUri: downloaded.uri,
        dispose: () => {
          try {
            if (downloaded.exists) downloaded.delete();
          } catch {
            // Ignore cleanup errors on unmount.
          }
        },
      };
    } catch (err) {
      try {
        if (tempFile.exists) tempFile.delete();
      } catch {
        // Ignore cleanup failures.
      }
      if (err instanceof Error && err.name === "AbortError") throw err;
      if (received && !(err instanceof DocumentViewerError)) {
        throw new DocumentViewerError(
          "display",
          err instanceof Error ? err.message : "Unable to read the downloaded file",
        );
      }
      throw mapUnknownError(err);
    }
  },
};
