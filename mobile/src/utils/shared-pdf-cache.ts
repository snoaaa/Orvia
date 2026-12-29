import { Directory, File, FileMode, Paths } from "expo-file-system";
import { sniffPdfFromBytes } from "./document-citation";
import {
  normalizeSharedFileUri,
  SHARED_PDF_MAX_BYTES,
  type SharedFileProblem,
  type SharedPdfFile,
} from "./shared-pdf";

const SHARED_CACHE_DIR = "orvia-shared";
let didStartupSweep = false;

export type StagedSharedPdfResult =
  | { ok: true; file: SharedPdfFile }
  | { ok: false; problem: SharedFileProblem | "unreadable" };

/**
 * Deletes any files left over in the app's own `orvia-shared` cache directory from a prior app process
 * (e.g. if the app was force-closed during a retryable upload error). Runs once per JS runtime startup.
 */
export function sweepOrphanedSharedPdfs(): void {
  if (process.env.EXPO_OS === "web" || didStartupSweep) return;
  didStartupSweep = true;
  try {
    const dir = new Directory(Paths.cache, SHARED_CACHE_DIR);
    if (dir.exists) dir.delete();
  } catch {
    // Best-effort startup cleanup.
  }
}

/**
 * Inspects a file copied into the cache by `expo-sharing` and moves it into an app-owned cache file so
 * `clearSharedPayloads()` can be called immediately without losing the file across retries or causing the
 * same `content://` URI to be ignored if shared again later.
 *
 * Also checks the actual file on disk for existence, non-zero byte size, the 50 MB cap (when the Android
 * content provider omitted `OpenableColumns.SIZE`), and `%PDF-` magic bytes matching the API validator.
 */
export async function inspectAndStageSharedPdf(file: SharedPdfFile): Promise<StagedSharedPdfResult> {
  try {
    const src = new File(normalizeSharedFileUri(file.uri));
    if (!src.exists) {
      return { ok: false, problem: "unreadable" };
    }

    const diskSize = src.size;
    if (!Number.isFinite(diskSize) || diskSize <= 0) {
      return { ok: false, problem: "not_pdf" };
    }
    if (diskSize > SHARED_PDF_MAX_BYTES) {
      return { ok: false, problem: "too_large" };
    }

    const handle = src.open(FileMode.ReadOnly);
    let headerBytes: Uint8Array;
    try {
      headerBytes = await handle.readBytes(Math.min(1024, diskSize));
    } finally {
      handle.close();
    }
    if (!sniffPdfFromBytes(headerBytes)) {
      return { ok: false, problem: "not_pdf" };
    }

    const stagingDir = new Directory(Paths.cache, SHARED_CACHE_DIR);
    stagingDir.create({ intermediates: true, idempotent: true });
    // Keep a simple ASCII filename on disk to avoid path-encoding issues while preserving `file.name` for upload.
    const dest = new File(
      stagingDir,
      `${Date.now()}-${Math.random().toString(36).slice(2, 10)}.pdf`,
    );
    try {
      await src.move(dest, { overwrite: true });
    } catch {
      await src.copy(dest, { overwrite: true });
    }

    return {
      ok: true,
      file: {
        ...file,
        uri: normalizeSharedFileUri(dest.uri),
        size: diskSize,
      },
    };
  } catch {
    return { ok: false, problem: "unreadable" };
  }
}

/** Deletes a single staged shared PDF by URI (scoped strictly to `orvia-shared/`). */
export function deleteStagedSharedPdf(uri: string | null | undefined): void {
  if (!uri || process.env.EXPO_OS === "web") return;
  try {
    const normalized = normalizeSharedFileUri(uri);
    if (!normalized.includes(`/${SHARED_CACHE_DIR}/`)) return;
    const file = new File(normalized);
    if (file.exists) file.delete();
  } catch {
    // Best-effort cache cleanup.
  }
}
