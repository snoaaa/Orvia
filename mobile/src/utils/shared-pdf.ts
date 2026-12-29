/**
 * Rules for a PDF shared into the app from another app's share menu (#136, Android). No React or Expo import, so
 * they run under `node --test`. The upload itself reuses the import controller (same size check, space picker,
 * progress and errors); this only decides what to do with a shared file.
 */

/** Largest file accepted by the upload endpoint (API default, 50 MB), same as `MAX_UPLOAD_BYTES`. */
export const SHARED_PDF_MAX_BYTES = 50 * 1024 * 1024;

/** What the share gave us about one file (fields of an `expo-sharing` resolved payload). */
export interface SharedFileCandidate {
  /** `file://` copy of the shared file in the app cache. */
  uri: string | null;
  name: string | null;
  mimeType: string | null;
  size: number | null;
}

export interface SharedPdfFile {
  uri: string;
  name: string;
  mimeType: "application/pdf";
  size?: number;
}

export type SharedFileProblem = "not_pdf" | "too_large";

export type SharedFileValidation =
  | { ok: true; file: SharedPdfFile }
  | { ok: false; problem: SharedFileProblem; fileName: string };

const PDF_MIME_TYPES = new Set(["application/pdf", "application/x-pdf"]);
/** Some apps share any file as a generic binary: the original extension then decides. */
const GENERIC_MIME_TYPES = new Set(["", "application/octet-stream", "binary/octet-stream"]);

function baseMime(mimeType: string | null): string {
  return mimeType?.split(";")[0]?.trim().toLowerCase() ?? "";
}

function lastPathSegment(uri: string): string {
  const clean = uri.split(/[?#]/)[0] ?? "";
  const segment = clean.slice(clean.lastIndexOf("/") + 1);
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function rawCandidateName(candidate: SharedFileCandidate): string {
  const explicit = candidate.name?.trim();
  if (explicit) return explicit;
  return candidate.uri ? lastPathSegment(candidate.uri) : "";
}

function sanitizeFileName(raw: string): string {
  return raw
    .replace(/[\x00-\x1f]/g, "")
    .replace(/[\\/]+/g, "_")
    .trim();
}

/**
 * Normalizes Android `java.io.File.toURI()` single-slash `file:/...` URIs to `file:///...`
 * so React Native and `expo-file-system` handle them uniformly.
 */
export function normalizeSharedFileUri(uri: string): string {
  return uri.replace(/^file:\/(?!\/)/i, "file:///");
}

/**
 * True when an incoming deep-link URL/path is the synthetic `orvia://expo-sharing` landing URI
 * emitted by `expo-sharing` on Android cold/warm share starts.
 */
export function isExpoSharingPath(path: string | null | undefined): boolean {
  if (!path) return false;
  const clean = path.trim().split(/[?#]/)[0]?.replace(/\/+$/, "") ?? "";
  const withoutScheme = clean.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/^\/+/, "");
  return withoutScheme.toLowerCase() === "expo-sharing";
}

/** A readable file name without path separators; `.pdf` is added when the name has no extension of its own. */
export function sharedFileName(candidate: SharedFileCandidate, fallback: string): string {
  const cleaned = sanitizeFileName(rawCandidateName(candidate));
  const name = !cleaned || cleaned === "." || cleaned === ".." || /^_+$/.test(cleaned) ? fallback : cleaned;
  return /\.[A-Za-z0-9]{1,8}$/.test(name) ? name : `${name}.pdf`;
}

function looksLikePdf(candidate: SharedFileCandidate, rawName: string): boolean {
  const mime = baseMime(candidate.mimeType);
  if (PDF_MIME_TYPES.has(mime)) return true;
  // Check the original candidate name/segment, not the synthesized `.pdf`-suffixed fallback name.
  return GENERIC_MIME_TYPES.has(mime) && /\.pdf$/i.test(rawName);
}

/** Checks a shared file the way the file picker import does: it must be a PDF and at most 50 MB. */
export function validateSharedFile(
  candidate: SharedFileCandidate,
  options: { maxBytes?: number; fallbackName?: string } = {},
): SharedFileValidation {
  const rawName = sanitizeFileName(rawCandidateName(candidate));
  const name = sharedFileName(candidate, options.fallbackName ?? "document.pdf");
  if (!candidate.uri || !looksLikePdf(candidate, rawName)) {
    return { ok: false, problem: "not_pdf", fileName: name };
  }
  const size =
    candidate.size !== null && Number.isFinite(candidate.size) && candidate.size >= 0
      ? candidate.size
      : undefined;
  if (size !== undefined && size > (options.maxBytes ?? SHARED_PDF_MAX_BYTES)) {
    return { ok: false, problem: "too_large", fileName: name };
  }
  return {
    ok: true,
    file: {
      uri: normalizeSharedFileUri(candidate.uri),
      name,
      mimeType: "application/pdf",
      size,
    },
  };
}

/** The file of a share: the first payload that carries a file. One PDF at a time; text and links are ignored. */
export function firstSharedFile(candidates: readonly (SharedFileCandidate | null)[]): SharedFileCandidate | null {
  return candidates.find((candidate): candidate is SharedFileCandidate => Boolean(candidate?.uri)) ?? null;
}

export type SharedFileDecision =
  /** The session is still being restored: nothing is decided yet. */
  | { action: "wait_for_session" }
  /** Signed out: keep the share, the app shows the sign-in screen, and decides again after sign-in. */
  | { action: "wait_for_sign_in" }
  /** Signed in without `documents:manage`: tell the user and drop the file. */
  | { action: "no_permission" }
  /** Not a PDF or too large: tell the user and drop the file. */
  | { action: "invalid"; problem: SharedFileProblem; fileName: string }
  /** Hand the file to the import flow (space picker, then upload). */
  | { action: "import"; file: SharedPdfFile };

export function decideSharedFile(input: {
  sessionReady: boolean;
  signedIn: boolean;
  canManage: boolean;
  validation: SharedFileValidation;
}): SharedFileDecision {
  if (!input.sessionReady) return { action: "wait_for_session" };
  if (!input.signedIn) return { action: "wait_for_sign_in" };
  if (!input.canManage) return { action: "no_permission" };
  if (!input.validation.ok) {
    return { action: "invalid", problem: input.validation.problem, fileName: input.validation.fileName };
  }
  return { action: "import", file: input.validation.file };
}

/**
 * Whether the shared copy can be deleted once an import ended. A retryable failure (network, 401, 5xx) keeps it so
 * Retry can send the same file; everything else (success, cancel, a refusal that retrying cannot fix) clears it, so
 * the same file never comes back at the next start.
 */
export function shouldClearSharedFile(
  outcome: { status: "success" | "cancelled" | "dismissed" } | { status: "error"; retryable: boolean },
): boolean {
  return outcome.status !== "error" || !outcome.retryable;
}
