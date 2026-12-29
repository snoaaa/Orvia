/** What the user was asked to pick; selects the wording of the "wrong type" error. */
export type ImportFileKind = "pdf" | "image";

export type ImportErrorKind =
  | "invalidType" // picked file is not a PDF / JPEG / PNG / HEIC (checked locally)
  | "tooLarge" // over 50 MB (checked locally)
  | "cameraDenied" // camera permission refused, nothing sent
  | "unauthenticated" // 401
  | "forbidden" // 403: no documents:manage or space outside the user's school
  | "notFound" // 404: the space no longer exists
  | "duplicate" // 409: same file already imported in this space
  | "payloadTooLarge" // 413: the API refused the size
  | "badRequest" // other 4xx (e.g. 400 unsupported or corrupt file)
  | "network"
  | "generic";

export type ImportErrorResult =
  | { kind: "cancelled" }
  | { kind: ImportErrorKind; message?: string };

/** The few `ApiError` fields the classification needs (keeps this file dependency-free). */
export interface ImportErrorLike {
  status: number;
  isNetworkError: boolean;
  code?: string;
  message: string;
}

function isImportErrorLike(err: unknown): err is ImportErrorLike {
  if (typeof err !== "object" || err === null) return false;
  const e = err as Partial<ImportErrorLike>;
  return typeof e.status === "number" && typeof e.isNetworkError === "boolean";
}

/**
 * Maps an upload failure to what the screen shows. `message` is the API's own
 * message (400/403/404/409/413); the view prefers it and falls back to a
 * translated sentence for the kind.
 */
export function classifyImportError(err: unknown): ImportErrorResult {
  if (!isImportErrorLike(err)) return { kind: "generic" };
  if (err.code === "ABORTED") return { kind: "cancelled" };
  if (err.isNetworkError) return { kind: "network" };

  const message = err.message || undefined;
  switch (err.status) {
    case 401:
      return { kind: "unauthenticated" };
    case 403:
      return { kind: "forbidden", message };
    case 404:
      return { kind: "notFound", message };
    case 409:
      return { kind: "duplicate", message };
    case 413:
      return { kind: "payloadTooLarge", message };
    default:
      if (err.status >= 400 && err.status < 500) return { kind: "badRequest", message };
      return { kind: "generic" };
  }
}

/** A failed import that retrying the same file cannot fix. */
export function isRetryableImportError(kind: ImportErrorKind): boolean {
  return (
    kind !== "invalidType" &&
    kind !== "tooLarge" &&
    kind !== "payloadTooLarge" &&
    kind !== "duplicate" &&
    kind !== "forbidden" &&
    kind !== "notFound" &&
    kind !== "badRequest" &&
    kind !== "cameraDenied"
  );
}
