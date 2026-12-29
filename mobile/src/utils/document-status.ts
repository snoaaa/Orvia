/** Statuses after which a document version no longer changes by itself (spec §3.1). */
export function isFinalProcessingState(status: string | null | undefined): boolean {
  return status === "available" || status === "error";
}

/** The processing states a version goes through, in order, before it is final. */
export const PROCESSING_STATES = ["pending", "ocr", "segmentation", "indexing"] as const;

/** Delay between two refreshes while documents are still being processed. */
export const POLL_INTERVAL_MS = 4_000;
/** Automatic refresh stops after this long; a manual refresh starts it again. */
export const POLL_MAX_DURATION_MS = 5 * 60_000;
/** Number of automatic refreshes allowed in one budget (≈ 75). */
export const MAX_POLLS = Math.round(POLL_MAX_DURATION_MS / POLL_INTERVAL_MS);

/** True when a listed document's current version is still going through processing. */
export function hasProcessingDocuments(
  documents: readonly { currentVersion?: { status: string } | null }[],
): boolean {
  return documents.some(
    (doc) => doc.currentVersion != null && !isFinalProcessingState(doc.currentVersion.status),
  );
}

/**
 * The list right after a retry was accepted (#275): the document is back to `pending`, which starts the automatic
 * refresh again.
 */
export function markQueuedAgain<
  T extends {
    id: string;
    currentVersion?: { status: string; statusError?: string | null; errorReason?: string | null } | null;
  },
>(documents: readonly T[], documentId: string): T[] {
  return documents.map((doc) =>
    doc.id === documentId && doc.currentVersion
      ? {
          ...doc,
          currentVersion: { ...doc.currentVersion, status: "pending", statusError: null, errorReason: null },
        }
      : doc,
  );
}

export interface PollingInput {
  /** Document managers only; readers are never polled. */
  canSeeStatus: boolean;
  isFocused: boolean;
  isAppActive: boolean;
  hasProcessing: boolean;
  /** Stopped for good until a manual refresh (401/403). */
  stopped: boolean;
  pollsDone: number;
}

/** Whether the next automatic refresh should be scheduled. */
export function shouldPoll(input: PollingInput): boolean {
  return (
    input.canSeeStatus &&
    input.isFocused &&
    input.isAppActive &&
    input.hasProcessing &&
    !input.stopped &&
    input.pollsDone < MAX_POLLS
  );
}

/**
 * Documents are still processing but automatic refresh gave up (time limit or
 * lost session) — the screen tells the user to refresh by hand. Not the case
 * when polling merely waits for focus or the app to come back.
 */
export function isAutoRefreshPaused(
  input: Pick<PollingInput, "canSeeStatus" | "hasProcessing" | "stopped" | "pollsDone">,
): boolean {
  return (
    input.canSeeStatus &&
    input.hasProcessing &&
    (input.stopped || input.pollsDone >= MAX_POLLS)
  );
}

/**
 * Merges a refreshed page-1 polling snapshot (`fresh`) covering up to `limit`
 * items with previously loaded documents (`prev`): drops documents deleted or
 * archived within the re-fetched window while keeping loaded tail rows beyond
 * `limit` without duplicating updated items.
 */
export function mergePolledDocuments<T extends { id: string }>(
  prev: readonly T[],
  fresh: readonly T[],
  limit: number,
): T[] {
  const freshIds = new Set(fresh.map((d) => d.id));
  const tail =
    fresh.length < limit || prev.length <= limit
      ? []
      : prev.slice(limit).filter((d) => !freshIds.has(d.id));
  return [...fresh, ...tail];
}
