import { getApiBaseUrl, isMockAiEnabled } from "@/config/env";
import type {
  DocumentItem,
  DocumentViewerErrorCode,
  DocumentViewerPayload,
  ListDocumentsQuery,
  PaginatedDocuments,
} from "@/models/document";
import {
  detectDocumentSourceKind,
  detectViewableMimeFromBytes,
  extensionForMime,
  isKnownNonViewableBytes,
  uint8ArrayToBase64,
} from "@/utils/document-citation";
import { File, FileMode, Paths } from "expo-file-system";
import { Platform } from "react-native";
import { ApiError, apiClient, getAccessToken, notifyUnauthorized } from "./api";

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
  const baseUrl = getApiBaseUrl();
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

export const documentService = {
  async listDocuments(query: ListDocumentsQuery = {}): Promise<PaginatedDocuments> {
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
      return await apiClient.get<PaginatedDocuments>(path);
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

    if (isMockAiEnabled() && cleanId.startsWith("mock-")) {
      const title = options.fallbackTitle || "Document de démonstration";
      const safeTitle = title
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
      const versionNumber = options.versionNoHint ?? 1;
      const svg = [
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 1040">',
        '<rect width="800" height="1040" fill="#ffffff"/>',
        '<rect x="44" y="44" width="712" height="952" rx="16" fill="#fafafa" stroke="#e4e4e7" stroke-width="2"/>',
        `<text x="68" y="108" font-family="sans-serif" font-size="24" font-weight="700" fill="#18181b">${safeTitle}</text>`,
        `<text x="68" y="140" font-family="monospace" font-size="14" fill="#71717a">v${versionNumber} · Extrait source vérifié</text>`,
        '<line x1="68" y1="168" x2="732" y2="168" stroke="#e4e4e7" stroke-width="1.5"/>',
        '<rect x="64" y="280" width="672" height="168" rx="10" fill="#fef3c7" stroke="#f59e0b" stroke-width="1.5" opacity="0.45"/>',
        '<text x="76" y="318" font-family="sans-serif" font-size="18" font-weight="600" fill="#18181b">Passage cité dans le document source</text>',
        '<text x="76" y="354" font-family="sans-serif" font-size="15" fill="#27272a">La rétropropagation applique la règle de dérivation en chaîne couche</text>',
        '<text x="76" y="380" font-family="sans-serif" font-size="15" fill="#27272a">par couche afin de calculer efficacement le gradient de la perte.</text>',
        '<text x="76" y="410" font-family="sans-serif" font-size="15" fill="#52525b">Chaque référence reste strictement liée au périmètre autorisé.</text>',
        '<line x1="68" y1="500" x2="710" y2="500" stroke="#e4e4e7" stroke-width="10" stroke-linecap="round"/>',
        '<line x1="68" y1="532" x2="640" y2="532" stroke="#e4e4e7" stroke-width="10" stroke-linecap="round"/>',
        '<line x1="68" y1="564" x2="690" y2="564" stroke="#f4f4f5" stroke-width="10" stroke-linecap="round"/>',
        "</svg>",
      ].join("");
      const dataUri = `data:image/svg+xml;base64,${uint8ArrayToBase64(new TextEncoder().encode(svg))}`;
      return {
        id: cleanId,
        title,
        versionRef: options.versionRef?.trim() || "latest",
        versionNumber,
        mimeType: "image/svg+xml",
        pageCount: 1,
        sourceKind: "image",
        imageUri: dataUri,
      };
    }

    const trimmedVersion = options.versionRef?.trim();
    const hasExplicitVersion = Boolean(trimmedVersion && trimmedVersion !== "latest");

    // Fetch document metadata first; if `GET /documents/:id` returns 403 while an explicit cited
    // version was requested, continue to `/versions/:version/stream` where citation-level
    // conversation authorization is checked by the backend (#104).
    let doc: DocumentItem | null = null;
    try {
      doc = await this.fetchDocumentMetadata(cleanId);
    } catch (err) {
      const mapped = mapUnknownError(err);
      if (mapped.code === "forbidden" && hasExplicitVersion) {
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
    const token = getAccessToken();
    const headers: Record<string, string> = {
      "Cache-Control": "no-cache",
      Pragma: "no-cache",
    };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    if (Platform.OS === "web") {
      try {
        const res = await fetch(streamUrl, {
          headers,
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

    try {
      const downloaded = await File.downloadFileAsync(streamUrl, tempFile, {
        headers,
        idempotent: true,
        signal: options.signal,
      });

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
      throw mapUnknownError(err);
    }
  },
};
