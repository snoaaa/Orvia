import type { CitationZone, DocumentViewerSourceKind } from "@/models/document";

function isFraction(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

/**
 * Validates and normalizes fractional page coordinates (`0..1` from top-left).
 * Mirrors the backend `MessageMapper.parseCitationZone` safety rule so invalid
 * or out-of-bounds rectangles are never drawn.
 */
export function parseCitationZone(input: unknown): CitationZone | null {
  if (!input) return null;

  let raw: unknown = input;
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (!trimmed) return null;
    try {
      raw = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }

  const record = raw as Record<string, unknown>;
  const { x, y, width, height } = record;
  if (!isFraction(x) || !isFraction(y) || !isFraction(width) || !isFraction(height)) {
    return null;
  }
  if (width === 0 || height === 0 || x + width > 1 + 1e-6 || y + height > 1 + 1e-6) {
    return null;
  }

  return {
    x,
    y,
    width: x + width <= 1 ? width : Math.max(0, 1 - x),
    height: y + height <= 1 ? height : Math.max(0, 1 - y),
  };
}

/**
 * Resolves a 1-based page number from an explicit `page` parameter or a
 * backend `pageOrImageId` string (`"page_14"`, `"page-14"`, or `"14"`).
 * Non-page identifiers (e.g. UUIDs or `"img_2"`) safely fall back to `1`.
 */
export function parsePageNumber(pageParam?: string, pageOrImageId?: string): number {
  if (pageParam) {
    const explicitMatch = pageParam.trim().match(/^(\d+)$/);
    if (explicitMatch) {
      const parsed = parseInt(explicitMatch[1], 10);
      if (Number.isFinite(parsed) && parsed >= 1) {
        return parsed;
      }
    }
  }

  if (pageOrImageId) {
    const pageIdMatch = pageOrImageId.trim().match(/^(?:page[_-]?)?(\d+)$/i);
    if (pageIdMatch) {
      const parsed = parseInt(pageIdMatch[1], 10);
      if (Number.isFinite(parsed) && parsed >= 1) {
        return parsed;
      }
    }
  }

  return 1;
}

export function detectDocumentSourceKind(mimeType?: string | null): DocumentViewerSourceKind | null {
  const normalized = mimeType?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (normalized === "application/pdf" || normalized.endsWith("/pdf")) {
    return "pdf";
  }
  if (normalized.startsWith("image/")) {
    return "image";
  }
  return null;
}

function matchesAscii(bytes: Uint8Array, offset: number, text: string): boolean {
  if (bytes.length < offset + text.length) return false;
  for (let i = 0; i < text.length; i += 1) {
    if (bytes[offset + i] !== text.charCodeAt(i)) {
      return false;
    }
  }
  return true;
}

const HEIC_BRANDS = new Set([
  "heic",
  "heix",
  "heim",
  "heis",
  "mif1",
  "msf1",
  "hevc",
  "hevx",
]);

/**
 * Checks leading bytes (allowing an optional UTF-8 BOM or leading whitespace) for `%PDF-`.
 */
export function sniffPdfFromBytes(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.length, 1024);
  for (let i = 0; i <= limit - 5; i += 1) {
    if (matchesAscii(bytes, i, "%PDF-")) {
      return true;
    }
  }
  return false;
}

export function sniffPdfFromBase64(base64: string): boolean {
  return base64.startsWith("JVBERi0");
}

/**
 * Inspects file magic bytes and returns a viewer-supported MIME type (`application/pdf`
 * or an `image/*` type), or `null` for unsupported formats (Office docs, text, binary).
 */
export function detectViewableMimeFromBytes(bytes: Uint8Array): string | null {
  if (bytes.length === 0) return null;

  if (sniffPdfFromBytes(bytes)) {
    return "application/pdf";
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }

  // JPEG: FF D8 FF
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }

  // GIF87a / GIF89a
  if (matchesAscii(bytes, 0, "GIF87a") || matchesAscii(bytes, 0, "GIF89a")) {
    return "image/gif";
  }

  // WebP: RIFF....WEBP
  if (matchesAscii(bytes, 0, "RIFF") && matchesAscii(bytes, 8, "WEBP")) {
    return "image/webp";
  }

  // BMP: BM
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return "image/bmp";
  }

  // ISO BMFF (HEIC/HEIF): ....ftyp<brand>
  if (bytes.length >= 12 && matchesAscii(bytes, 4, "ftyp")) {
    const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]).toLowerCase();
    if (HEIC_BRANDS.has(brand)) {
      return "image/heic";
    }
  }

  // SVG: skip optional UTF-8 BOM / whitespace and look for <svg or <?xml ... <svg
  const sampleLen = Math.min(bytes.length, 512);
  let head = "";
  for (let i = 0; i < sampleLen; i += 1) {
    head += String.fromCharCode(bytes[i]);
  }
  const cleanHead = head
    .replace(/^(?:\xEF\xBB\xBF|\uFEFF)+/, "")
    .trimStart()
    .toLowerCase();
  if (cleanHead.startsWith("<svg") || (cleanHead.startsWith("<?xml") && cleanHead.includes("<svg"))) {
    return "image/svg+xml";
  }

  return null;
}

export function isKnownNonViewableBytes(bytes: Uint8Array): boolean {
  // ZIP / OOXML (.docx/.pptx/.xlsx/.odt/.ods/.odp): PK\x03\x04
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04
  ) {
    return true;
  }
  // Legacy OLE2 (.doc/.ppt/.xls): D0 CF 11 E0 A1 B1 1A E1
  if (
    bytes.length >= 8 &&
    bytes[0] === 0xd0 &&
    bytes[1] === 0xcf &&
    bytes[2] === 0x11 &&
    bytes[3] === 0xe0 &&
    bytes[4] === 0xa1 &&
    bytes[5] === 0xb1 &&
    bytes[6] === 0x1a &&
    bytes[7] === 0xe1
  ) {
    return true;
  }
  return false;
}

export function extensionForMime(mimeType?: string | null): string {
  const normalized = mimeType?.split(";")[0]?.trim().toLowerCase() ?? "";
  switch (normalized) {
    case "application/pdf":
      return "pdf";
    case "image/png":
      return "png";
    case "image/jpeg":
    case "image/jpg":
      return "jpg";
    case "image/webp":
      return "webp";
    case "image/gif":
      return "gif";
    case "image/bmp":
      return "bmp";
    case "image/heic":
    case "image/heif":
      return "heic";
    case "image/svg+xml":
      return "svg";
    default:
      return "bin";
  }
}

const BASE64_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function uint8ArrayToBase64(bytes: Uint8Array): string {
  let out = "";
  const len = bytes.length;
  for (let i = 0; i < len; i += 3) {
    const a = bytes[i];
    const b = i + 1 < len ? bytes[i + 1] : 0;
    const c = i + 2 < len ? bytes[i + 2] : 0;
    const triple = (a << 16) | (b << 8) | c;
    out += BASE64_ALPHABET[(triple >> 18) & 63];
    out += BASE64_ALPHABET[(triple >> 12) & 63];
    out += i + 1 < len ? BASE64_ALPHABET[(triple >> 6) & 63] : "=";
    out += i + 2 < len ? BASE64_ALPHABET[triple & 63] : "=";
  }
  return out;
}

export function clampPage(page: number, totalPages: number): number {
  if (!Number.isFinite(page) || page < 1) return 1;
  if (totalPages >= 1 && page > totalPages) return totalPages;
  return Math.floor(page);
}
