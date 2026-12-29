/**
 * Why the processing of an imported document failed, in terms of what the user can do about it (#275).
 * Every kind but `temporary` comes from the file itself: sending the same file again would fail the same way.
 */
export type ProcessingFailureKind =
  | "protected" // password on the PDF
  | "damaged" // the file cannot be opened
  | "noText" // empty, or nothing readable on the pages
  | "unsupported" // not a format the service reads
  | "size" // empty or too large for the service
  | "infected" // refused by the antivirus
  | "missing" // the stored file is gone
  | "temporary"; // anything else: a problem of the service, or an unknown reason

const KIND_BY_CODE: Record<string, ProcessingFailureKind> = {
  RAG_PDF_ENCRYPTED: "protected",
  RAG_PDF_CORRUPTED: "damaged",
  RAG_DOCUMENT_CORRUPTED: "damaged",
  RAG_IMAGE_CORRUPTED: "damaged",
  RAG_CHECKSUM_MISMATCH: "damaged",
  RAG_NO_EXTRACTABLE_TEXT: "noText",
  RAG_EMPTY_DOCUMENT: "noText",
  RAG_UNSUPPORTED_DOCUMENT_FORMAT: "unsupported",
  RAG_DOCUMENT_SIZE_INVALID: "size",
  RAG_MALWARE_DETECTED: "infected",
  RAG_OBJECT_NOT_FOUND: "missing",
};

/** The API gives the reason as text that holds the code of the indexing service, e.g. `[RAG_PDF_ENCRYPTED] …`. */
export function processingFailureKind(reason: string | null | undefined): ProcessingFailureKind {
  const code = reason?.match(/\bRAG_[A-Z0-9_]+\b/)?.[0];
  return code && Object.hasOwn(KIND_BY_CODE, code) ? KIND_BY_CODE[code] : "temporary";
}

/** Whether processing the same file again can work. */
export function canRetryProcessing(kind: ProcessingFailureKind): boolean {
  return kind === "temporary";
}

/** The reason without its code, for an administrator; null when there is nothing more to say. */
export function processingFailureDetail(reason: string | null | undefined): string | null {
  return reason?.replace(/^\s*\[RAG_[A-Z0-9_]+\]\s*/, "").trim() || null;
}
