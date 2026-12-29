/**
 * Pure helpers of the streamed answer (#259, API contract #258): typed events, the decision to fall back to
 * polling, and a throttle that batches token updates. No React Native import, so `node --test` runs them.
 */
import type { ConversationMessage } from "@/models/chat";

export type AnswerStreamEvent =
  | { type: "start"; conversationId: string; messageId: string; userMessageId: string }
  | { type: "delta"; index: number; text: string }
  | { type: "final"; message: ConversationMessage; replacedText: boolean }
  | { type: "error"; code: string; message: string; retryable: boolean; messageId?: string };

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * Turns one SSE event into a typed one. Returns null for an unknown event name or a payload that does not have
 * the documented shape: the stream goes on (a newer server may add events), nothing is guessed.
 */
export function parseAnswerStreamEvent(sse: { event: string; data: string }): AnswerStreamEvent | null {
  let payload: Record<string, unknown> | null;
  try {
    payload = asRecord(JSON.parse(sse.data));
  } catch {
    return null;
  }
  if (!payload) return null;

  switch (sse.event) {
    case "start": {
      const messageId = nonEmptyString(payload.messageId);
      const conversationId = nonEmptyString(payload.conversationId);
      if (!messageId || !conversationId) return null;
      return {
        type: "start",
        conversationId,
        messageId,
        userMessageId: typeof payload.userMessageId === "string" ? payload.userMessageId : "",
      };
    }
    case "delta": {
      if (typeof payload.text !== "string") return null;
      return {
        type: "delta",
        index: typeof payload.index === "number" ? payload.index : -1,
        text: payload.text,
      };
    }
    case "final": {
      const message = asRecord(payload.message);
      if (!message || !nonEmptyString(message.id)) return null;
      return {
        type: "final",
        message: message as unknown as ConversationMessage,
        replacedText: payload.replacedText === true,
      };
    }
    case "error": {
      const code = nonEmptyString(payload.code);
      if (!code) return null;
      return {
        type: "error",
        code,
        message: typeof payload.message === "string" ? payload.message : "",
        retryable: payload.retryable === true,
        // Optional: the API may not send it, the id of the `start` event is used then.
        ...(nonEmptyString(payload.messageId) ? { messageId: payload.messageId as string } : {}),
      };
    }
    default:
      return null;
  }
}

export type StreamFailureReason =
  /** No streaming fetch, no readable body or no TextDecoder on this platform. */
  | "unsupported"
  /** The connection failed, went silent for too long, or the body was malformed. */
  | "connection"
  /** The server answered with an HTTP error before the stream (400/401/403/404/422/429/5xx). */
  | "http_status"
  /** The server sent an `error` event: the answer failed and is stored as failed. */
  | "error_event"
  /** The user pressed Stop, left the screen or started another chat. */
  | "aborted";

export type StreamFallbackAction =
  /** Nothing more to do: the client left on purpose. */
  | "stop"
  /** Show the error and the Retry button; a second request would only repeat it. */
  | "show_error"
  /** Ask again with `POST /messages`, then poll: no answer exists yet on the server. */
  | "ask_and_poll"
  /** Poll `GET .../status` of the message created by `start`: the server keeps generating and stores it. */
  | "poll";

/** HTTP answers a second request cannot change: the server refused this question for this user. */
const REFUSED_STATUSES = new Set([400, 401, 403, 422, 429]);

/**
 * What to do when a streamed answer does not end with `final` (#259).
 *
 * - Before `start`, no message was created yet: ask again the polling way, except when the server refused the
 *   request on purpose (validation, auth, rate limit), where the error is shown.
 * - After `start`, the answer exists on the server and is never asked twice: poll its status. Without a
 *   message id (it cannot happen with a valid `start`) there is nothing to poll, so the error is shown.
 * - An `error` event is the server's final word for that answer: shown with the Retry button, as polling does.
 */
export function decideStreamFallback(input: {
  started: boolean;
  messageId: string | null;
  reason: StreamFailureReason;
  status?: number;
}): StreamFallbackAction {
  if (input.reason === "aborted") return "stop";
  if (input.reason === "error_event") return "show_error";

  if (input.started) {
    return input.messageId ? "poll" : "show_error";
  }
  if (input.reason === "http_status" && input.status !== undefined && REFUSED_STATUSES.has(input.status)) {
    return "show_error";
  }
  return "ask_and_poll";
}

export interface ThrottleTimers {
  setTimeout: (callback: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}

export interface ThrottledText {
  /** Adds a delta; `onFlush` receives the whole text so far, at most once per interval. */
  append(delta: string): void;
  /** Emits the text now (on `final`, on an error, when the connection drops). */
  flush(): void;
  /** Forgets the timer without emitting (the stream was aborted). */
  cancel(): void;
  /** The whole text received so far, flushed or not. */
  readonly text: string;
}

export const DEFAULT_STREAM_FLUSH_MS = 50;

/**
 * Batches the tokens: the UI is updated every `intervalMs` instead of once per token, so a fast model does not
 * re-render the list hundreds of times a second.
 */
export function createThrottledText(
  onFlush: (text: string) => void,
  intervalMs: number = DEFAULT_STREAM_FLUSH_MS,
  timers: ThrottleTimers = {
    setTimeout: (callback, ms) => setTimeout(callback, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  },
): ThrottledText {
  let text = "";
  let timer: unknown = null;

  const clear = () => {
    if (timer !== null) {
      timers.clearTimeout(timer);
      timer = null;
    }
  };

  return {
    append(delta) {
      if (!delta) return;
      text += delta;
      if (timer === null) {
        timer = timers.setTimeout(() => {
          timer = null;
          onFlush(text);
        }, intervalMs);
      }
    },
    flush() {
      clear();
      onFlush(text);
    },
    cancel() {
      clear();
    },
    get text() {
      return text;
    },
  };
}
