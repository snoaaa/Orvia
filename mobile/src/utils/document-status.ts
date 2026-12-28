/** Statuses after which a document version no longer changes by itself (spec §3.1). */
export function isFinalProcessingState(status: string | null | undefined): boolean {
  return status === "available" || status === "error";
}

/** The processing states a version goes through, in order, before it is final. */
export const PROCESSING_STATES = ["pending", "ocr", "segmentation", "indexing"] as const;
