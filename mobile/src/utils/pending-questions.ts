/**
 * Rules of the queue of questions asked offline (#289). No React or Expo import, so they run under
 * `node --test`.
 *
 * Why no question is sent twice: a row is stored as `queued` before anything is sent, `sending` is stored before the
 * request, and the request carries the row id as `clientRequestId`, which the API stores with a unique index. If the
 * app is killed while sending, `reconcileOnStart` puts the row back to `queued` and it is sent again with the same id:
 * the API answers with the question it already has instead of creating a second one.
 */

export type PendingQuestionState = "queued" | "sending" | "sent" | "failed" | "cancelled";

export interface PendingQuestionRow {
  /** Client UUID, also sent as `clientRequestId` (idempotency key). */
  id: string;
  userId: string;
  /** Null for a question that starts a new conversation: it is created when the question is sent. */
  conversationId: string | null;
  /** Space of the new conversation (used only while `conversationId` is null). */
  spaceId: string | null;
  spaceName: string | null;
  /** Spaces to search; empty = the space of the conversation. */
  spaceIds: string[];
  question: string;
  state: PendingQuestionState;
  attempts: number;
  lastError: string | null;
  /** Id of the pending answer once the API accepted the question. */
  serverMessageId: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Questions that are still to be sent or need a decision: shown in the chat. */
export const VISIBLE_STATES: readonly PendingQuestionState[] = ["queued", "sending", "failed"];

/** After this many tries on server trouble (5xx, 429) the question is marked failed and the user decides. */
export const MAX_SEND_ATTEMPTS = 5;

const RETRY_DELAYS_MS = [5_000, 15_000, 45_000, 120_000];

/** Delay before the next try after `attempts` failed tries on server trouble. */
export function retryDelayMs(attempts: number): number {
  const index = Math.min(Math.max(0, Math.floor(attempts) - 1), RETRY_DELAYS_MS.length - 1);
  return RETRY_DELAYS_MS[index];
}

function byCreation(a: PendingQuestionRow, b: PendingQuestionRow): number {
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * The next question to send: the oldest queued one of the user, and none while another one is being sent, so
 * questions go out one at a time in the order they were asked.
 */
export function nextQuestionToSend(
  rows: readonly PendingQuestionRow[],
  userId: string,
): PendingQuestionRow | null {
  const mine = rows.filter((row) => row.userId === userId);
  if (mine.some((row) => row.state === "sending")) return null;
  return mine.filter((row) => row.state === "queued").sort(byCreation)[0] ?? null;
}

/**
 * Rows to fix when the app starts: a row left `sending` means the app stopped during the request, so nobody knows if the
 * API got it. It goes back to `queued` and is sent again with the same id; the API returns the existing question.
 */
export function reconcileOnStart(rows: readonly PendingQuestionRow[], now: string): PendingQuestionRow[] {
  return rows
    .filter((row) => row.state === "sending")
    .map((row) => ({ ...row, state: "queued" as const, updatedAt: now }));
}

/** Cancel is allowed before the request is made and after it failed, never during it: the API may already have it. */
export function canCancelQuestion(row: Pick<PendingQuestionRow, "state">): boolean {
  return row.state === "queued" || row.state === "failed";
}

/** Retry is offered for a question that failed. */
export function canRetryQuestion(row: Pick<PendingQuestionRow, "state">): boolean {
  return row.state === "failed";
}

/**
 * Questions of a conversation that the chat still has to show. On the new-conversation screen (`conversationId` null)
 * these are the ones asked from that screen (`draftIds`), even after their conversation was created by the send.
 */
export function visibleQuestions(
  rows: readonly PendingQuestionRow[],
  conversationId: string | null,
  draftIds?: ReadonlySet<string>,
): PendingQuestionRow[] {
  return rows
    .filter((row) => {
      if (!VISIBLE_STATES.includes(row.state)) return false;
      if (conversationId === null) return row.conversationId === null || Boolean(draftIds?.has(row.id));
      return row.conversationId === conversationId;
    })
    .sort(byCreation);
}

export type SendFailureAction =
  /** No connection: back to queued, wait for the network to return. */
  | "wait_for_network"
  /** The API is busy or failing: back to queued, try again after `retryDelayMs`. */
  | "retry_later"
  /** The session is not valid (401/403): back to queued and stop the whole queue until the user signs in again. */
  | "stop_session"
  /** The API refused the question (400, 404...): mark it failed, the user retries or cancels. */
  | "fail";

export interface SendFailure {
  code?: string;
  status?: number;
}

/** What to do with a question whose request failed (`code` is a ChatServiceError code). `attempts` includes this try. */
export function classifySendFailure(failure: SendFailure, attempts: number): SendFailureAction {
  const { code, status } = failure;
  if (code === "network" || code === "timeout") return "wait_for_network";
  if (code === "unauthorized" || code === "forbidden" || status === 401 || status === 403) return "stop_session";
  const serverTrouble = code === "server" && (status === undefined || status === 429 || status >= 500);
  if (serverTrouble) return attempts >= MAX_SEND_ATTEMPTS ? "fail" : "retry_later";
  return "fail";
}

const KEEP_FINISHED_MS = 24 * 60 * 60 * 1000;

/** Sent and cancelled rows are only kept for a day (the conversation holds the question once it is sent). */
export function shouldPurge(row: PendingQuestionRow, nowMs: number): boolean {
  if (row.state !== "sent" && row.state !== "cancelled") return false;
  const updated = Date.parse(row.updatedAt);
  return Number.isFinite(updated) && nowMs - updated > KEEP_FINISHED_MS;
}
