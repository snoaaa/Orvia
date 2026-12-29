import {
  ChatServiceError,
  mapChatApiError,
  normalizeConversationTitle,
  normalizeQuestionInput,
} from "@/utils/chat-helpers";
import {
  canCancelQuestion,
  canRetryQuestion,
  classifySendFailure,
  nextQuestionToSend,
  reconcileOnStart,
  retryDelayMs,
  shouldPurge,
  type PendingQuestionRow,
} from "@/utils/pending-questions";
import { conversationService } from "./conversation-service";
import { generateUuid } from "./device-id";
import { localStorage } from "./storage";

export interface EnqueueInput {
  /** Null when the question starts a new conversation, created when the question is sent. */
  conversationId: string | null;
  /** Space of the new conversation. */
  spaceId: string | null;
  spaceName: string | null;
  spaceIds: string[];
  question: string;
}

type RowsListener = (userId: string, rows: PendingQuestionRow[]) => void;
type SentListener = (row: PendingQuestionRow) => void;

const rowsListeners = new Set<RowsListener>();
const sentListeners = new Set<SentListener>();

/** Every change of the queue goes through this chain, so a cancel never runs between "pick" and "mark sending". */
let lock: Promise<unknown> = Promise.resolve();
function locked<T>(fn: () => Promise<T>): Promise<T> {
  const run = lock.then(fn, fn);
  lock = run.catch(() => undefined);
  return run;
}

let processing = false;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
/** Bumped when the queue is stopped (sign-out) so a request in flight writes nothing after the data was wiped. */
let generation = 0;
/** After a 401/403 the queue waits for the next start instead of retrying with a session that is not valid. */
let sessionStopped = false;

async function emit(userId: string): Promise<void> {
  if (rowsListeners.size === 0) return;
  const rows = await localStorage.getPendingQuestions(userId).catch(() => []);
  rowsListeners.forEach((listener) => listener(userId, rows));
}

async function persist(userId: string, row: PendingQuestionRow): Promise<PendingQuestionRow> {
  const next = { ...row, updatedAt: new Date().toISOString() };
  await localStorage.savePendingQuestion(userId, next);
  return next;
}

async function readRow(userId: string, id: string): Promise<PendingQuestionRow | null> {
  const rows = await localStorage.getPendingQuestions(userId);
  return rows.find((row) => row.id === id) ?? null;
}

function clearRetryTimer(): void {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
}

/**
 * Questions asked offline (#289): stored on the device, sent one at a time in the order they were asked once the
 * API is reachable, never twice (see `utils/pending-questions.ts`).
 */
export const pendingQuestionService = {
  subscribe(listener: RowsListener): () => void {
    rowsListeners.add(listener);
    return () => rowsListeners.delete(listener);
  },

  /** Called once for each question the API accepted, with the conversation it ended up in. */
  onSent(listener: SentListener): () => void {
    sentListeners.add(listener);
    return () => sentListeners.delete(listener);
  },

  list(userId: string): Promise<PendingQuestionRow[]> {
    return localStorage.getPendingQuestions(userId);
  },

  /** Stores a question before anything is sent. Resolves once it is on disk. */
  enqueue(userId: string, input: EnqueueInput): Promise<PendingQuestionRow> {
    return locked(async () => {
      const now = new Date().toISOString();
      const row: PendingQuestionRow = {
        id: generateUuid(),
        userId,
        conversationId: input.conversationId,
        spaceId: input.spaceId,
        spaceName: input.spaceName,
        spaceIds: input.spaceIds,
        question: normalizeQuestionInput(input.question),
        state: "queued",
        attempts: 0,
        lastError: null,
        serverMessageId: null,
        createdAt: now,
        updatedAt: now,
      };
      await localStorage.savePendingQuestion(userId, row);
      await emit(userId);
      return row;
    });
  },

  /** Cancels a queued or failed question. Refused while it is being sent: the API may already have it. */
  cancel(userId: string, id: string): Promise<boolean> {
    return locked(async () => {
      const row = await readRow(userId, id);
      if (!row || !canCancelQuestion(row)) return false;
      await persist(userId, { ...row, state: "cancelled" });
      await emit(userId);
      return true;
    });
  },

  /** Puts a failed question back in the queue; the same id is used, so the API still never stores it twice. */
  retry(userId: string, id: string): Promise<boolean> {
    return locked(async () => {
      const row = await readRow(userId, id);
      if (!row || !canRetryQuestion(row)) return false;
      await persist(userId, { ...row, state: "queued", attempts: 0, lastError: null });
      await emit(userId);
      return true;
    });
  },

  /** App start or sign-in: a question left "sending" by a kill goes back to the queue, old finished rows are removed. */
  start(userId: string): Promise<void> {
    sessionStopped = false;
    return locked(async () => {
      const rows = await localStorage.getPendingQuestions(userId);
      const now = new Date().toISOString();
      for (const row of reconcileOnStart(rows, now)) await localStorage.savePendingQuestion(userId, row);
      const nowMs = Date.now();
      for (const row of rows) {
        if (shouldPurge(row, nowMs)) await localStorage.deletePendingQuestion(userId, row.id);
      }
      await emit(userId);
    });
  },

  /** Sign-out: nothing more is sent or written. The rows are wiped with the rest of the offline data. */
  stop(): void {
    generation += 1;
    sessionStopped = false;
    clearRetryTimer();
  },

  /**
   * Sends the queued questions one at a time, oldest first, until none is left or one cannot be sent now. Safe to call
   * often: a run already in progress is not doubled.
   */
  async process(userId: string): Promise<void> {
    if (processing || sessionStopped) return;
    processing = true;
    clearRetryTimer();
    const runGeneration = generation;
    try {
      for (;;) {
        const claimed = await locked(async () => {
          if (runGeneration !== generation) return null;
          const next = nextQuestionToSend(await localStorage.getPendingQuestions(userId), userId);
          if (!next) return null;
          // Stored before the request: if the app is killed now, the next start sends it again with the same id.
          const sending = await persist(userId, { ...next, state: "sending" });
          await emit(userId);
          return sending;
        });
        if (!claimed) break;

        const keepGoing = await sendOne(userId, claimed, runGeneration);
        if (!keepGoing) break;
      }
    } finally {
      processing = false;
    }
  },
};

/** Sends one claimed question. Returns false when the run must stop (no network, session, server trouble, stopped). */
async function sendOne(userId: string, claimed: PendingQuestionRow, runGeneration: number): Promise<boolean> {
  let row = claimed;
  try {
    let conversationId = row.conversationId;
    if (!conversationId) {
      if (!row.spaceId) throw new ChatServiceError("validation", "No space for the new conversation", { status: 400 });
      const created = await conversationService.createConversation({
        userId,
        spaceId: row.spaceId,
        title: normalizeConversationTitle(row.question).slice(0, 80) || row.question.slice(0, 80),
        clientRequestId: row.id,
      });
      if (runGeneration !== generation) return false;
      conversationId = created.id;
      // Remembered before asking: a restart then asks in this conversation instead of creating another.
      row = await persist(userId, { ...row, conversationId });
    }

    const accepted = await conversationService.askQuestion(conversationId, {
      question: row.question,
      spaceIds: row.spaceIds.length > 0 ? row.spaceIds : undefined,
      clientRequestId: row.id,
    });
    if (runGeneration !== generation) return false;

    const sent = await locked(async () => {
      const done = await persist(userId, { ...row, state: "sent", serverMessageId: accepted.id, lastError: null });
      await emit(userId);
      return done;
    });
    sentListeners.forEach((listener) => listener(sent));
    return true;
  } catch (err) {
    if (runGeneration !== generation) return false;
    const mapped = mapChatApiError(err);
    const attempts = row.attempts + 1;
    const action = classifySendFailure({ code: mapped.code, status: mapped.status }, attempts);

    await locked(async () => {
      if (runGeneration !== generation) return;
      if (action === "fail") {
        await persist(userId, { ...row, state: "failed", attempts, lastError: mapped.code });
      } else {
        // Back in the queue, to be sent again with the same id.
        await persist(userId, {
          ...row,
          state: "queued",
          attempts: action === "retry_later" ? attempts : row.attempts,
          lastError: null,
        });
      }
      await emit(userId);
    });

    if (action === "fail") return true;
    if (action === "stop_session") sessionStopped = true;
    if (action === "retry_later") {
      clearRetryTimer();
      retryTimer = setTimeout(() => void pendingQuestionService.process(userId), retryDelayMs(attempts));
    }
    return false;
  }
}
