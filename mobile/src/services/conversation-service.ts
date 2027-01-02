import type {
  AnswerReport,
  Conversation,
  ConversationDetail,
  ConversationMessage,
  ListConversationsQuery,
  MessageGenerationStatusResult,
  PaginatedConversations,
  PaginatedSavedAnswers,
  ReportReason,
  SavedAnswer,
  ShareAnswerResult,
} from "@/models/chat";
import type { ListSpacesQuery, PaginatedSpaces } from "@/models/space";
import {
  ChatServiceError,
  QUESTION_MAX_LENGTH,
  QUESTION_MAX_SPACES,
  buildListConversationsSearchParams,
  isValidReportReason,
  mapChatApiError,
  normalizeConversationTitle,
  normalizeQuestionInput,
  normalizeReportFeedback,
  normalizeSpaceIds,
  type ChatServiceErrorCode,
} from "@/utils/chat-helpers";
import { ApiError, STREAM_UNSUPPORTED_CODE, apiClient } from "./api";
import {
  decideStreamFallback,
  parseAnswerStreamEvent,
  type StreamFailureReason,
} from "@/utils/answer-stream";
import { spaceService } from "./space-service";
import {
  canServeConversationListFromCache,
  shouldEvictFromCache,
  shouldFallbackToCache,
} from "@/utils/offline-mappers";
import { spacesCacheCompleteKey } from "@/utils/local-search";
import { getRequestLocale } from "@/utils/request-locale";
import { getOfflineOwner, localStorage } from "./storage";

const UNTITLED = { fr: "Nouvelle discussion", en: "New conversation" } as const;

/** How a streamed answer ended (#259); see `conversationService.askQuestionStream`. */
export type AnswerStreamOutcome =
  | { kind: "done"; message: ConversationMessage; messageId: string | null }
  | { kind: "error"; error: ChatServiceError; messageId: string | null }
  | { kind: "poll"; messageId: string }
  | { kind: "ask_and_poll" }
  | { kind: "stopped"; messageId: string | null };

export {
  ChatServiceError,
  QUESTION_MAX_LENGTH,
  QUESTION_MAX_SPACES,
  mapChatApiError,
  normalizeQuestionInput,
  normalizeSpaceIds,
  type ChatServiceErrorCode,
};

/** Cache writes are best effort and never block or fail the online call. */
function cacheInBackground(task: (userId: string) => Promise<void>): void {
  const userId = getOfflineOwner();
  if (!userId) {
    if (__DEV__) console.warn("[offline] cache write skipped: no signed-in owner yet");
    return;
  }
  void task(userId).catch((err) => {
    if (__DEV__) console.warn("[offline] cache write failed", err);
  });
}

/**
 * A completed answer is cached by re-reading the conversation (messages, citations and excerpts included),
 * so the offline copy is the same payload the screen shows when it opens the conversation later.
 */
function cacheCompletedConversation(conversationId: string): void {
  void conversationService.getConversation(conversationId).catch(() => {});
}

/** One page holding everything cached, shaped like a server page. */
function singlePage<T>(data: T[], limit: number | undefined) {
  return { data, total: data.length, page: 1, limit: limit ?? Math.max(data.length, 1), totalPages: 1 };
}

const DEFAULT_POLL_INTERVAL_MS = 900;
const DEFAULT_MAX_POLL_WAIT_MS = 60_000;

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ChatServiceError("aborted", "Polling aborted"));
      return;
    }

    const onAbort = () => {
      clearTimeout(timer);
      reject(new ChatServiceError("aborted", "Polling aborted"));
    };

    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export const conversationService = {
  async listAuthorizedSpaces(
    query: ListSpacesQuery = {},
    signal?: AbortSignal,
  ): Promise<PaginatedSpaces> {
    const trimmedSearch = query.search?.trim().slice(0, 100);

    try {
      const res = await spaceService.listSpaces(query, signal);
      if (!trimmedSearch && (!query.page || query.page === 1)) {
        const complete = res.total <= res.data.length;
        cacheInBackground(async (userId) => {
          // The on-device search only hides conversations of a space missing from a list known to be complete (#288).
          const flagKey = spacesCacheCompleteKey(userId);
          await localStorage.setPreference(flagKey, "0");
          await localStorage.saveCachedSpaces(userId, res.data);
          if (complete) await localStorage.setPreference(flagKey, String(res.data.length));
        });
      }
      return res;
    } catch (err) {
      const mapped = mapChatApiError(err);
      const userId = getOfflineOwner();
      if (userId && shouldFallbackToCache(mapped) && !trimmedSearch && (!query.page || query.page === 1)) {
        const cached = await localStorage.getCachedSpaces(userId).catch(() => []);
        if (cached.length > 0) return singlePage(cached, query.limit);
      }
      throw mapped;
    }
  },

  async listConversations(
    query: ListConversationsQuery = {},
    signal?: AbortSignal,
  ): Promise<PaginatedConversations> {
    const qs = buildListConversationsSearchParams(query);
    const path = qs ? `/conversations?${qs}` : "/conversations";
    const readableFromCache = canServeConversationListFromCache(query);
    try {
      const res = await apiClient.get<PaginatedConversations>(path, { signal });
      // Every list the user sees is stored, whatever the page, limit or filters (upsert by id).
      cacheInBackground((userId) => localStorage.saveConversationList(userId, res.data));
      return res;
    } catch (err) {
      const mapped = mapChatApiError(err);
      const userId = getOfflineOwner();
      if (userId && readableFromCache && shouldFallbackToCache(mapped)) {
        const cached = await localStorage.getOfflineConversations(userId).catch(() => []);
        if (cached.length > 0) return singlePage(cached, query.limit);
      }
      throw mapped;
    }
  },

  async createConversation(input: {
    userId: string;
    spaceId: string;
    title: string;
    /** Idempotency key (#289): the same key returns the conversation already created for it. */
    clientRequestId?: string;
    signal?: AbortSignal;
  }): Promise<Conversation> {
    const cleanTitle = normalizeConversationTitle(input.title) || UNTITLED[getRequestLocale()];
    try {
      const created = await apiClient.post<Conversation>(
        "/conversations",
        {
          userId: input.userId,
          spaceId: input.spaceId,
          title: cleanTitle,
          ...(input.clientRequestId ? { clientRequestId: input.clientRequestId } : {}),
        },
        { signal: input.signal },
      );
      cacheInBackground((userId) => localStorage.saveConversationList(userId, [created]));
      return created;
    } catch (err) {
      throw mapChatApiError(err);
    }
  },

  async getConversation(
    conversationId: string,
    signal?: AbortSignal,
  ): Promise<ConversationDetail> {
    const cleanId = conversationId.trim();
    if (!cleanId) {
      throw new ChatServiceError("validation", "Missing conversation ID", { status: 400 });
    }
    try {
      const detail = await apiClient.get<ConversationDetail>(
        `/conversations/${encodeURIComponent(cleanId)}`,
        { signal },
      );
      cacheInBackground((userId) => localStorage.saveConversationDetail(userId, detail));
      return detail;
    } catch (err) {
      const mapped = mapChatApiError(err);
      const userId = getOfflineOwner();
      if (userId) {
        if (shouldEvictFromCache(mapped)) {
          // Access lost or conversation deleted: it must not stay readable on this device.
          await localStorage.deleteOfflineConversation(userId, cleanId).catch(() => {});
        } else if (shouldFallbackToCache(mapped)) {
          const cached = await localStorage.getOfflineConversationDetail(userId, cleanId).catch(() => null);
          if (cached) return cached;
        }
      }
      throw mapped;
    }
  },

  async renameConversation(
    conversationId: string,
    title: string,
    signal?: AbortSignal,
  ): Promise<Conversation> {
    const cleanId = conversationId.trim();
    const cleanTitle = normalizeConversationTitle(title);
    if (!cleanId || !cleanTitle) {
      throw new ChatServiceError("validation", "Invalid conversation title", { status: 400 });
    }
    try {
      const updated = await apiClient.patch<Conversation>(
        `/conversations/${encodeURIComponent(cleanId)}`,
        { title: cleanTitle },
        { signal },
      );
      cacheInBackground((userId) => localStorage.saveConversationList(userId, [updated]));
      return updated;
    } catch (err) {
      throw mapChatApiError(err);
    }
  },

  async deleteConversation(
    conversationId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const cleanId = conversationId.trim();
    if (!cleanId) {
      throw new ChatServiceError("validation", "Missing conversation ID", { status: 400 });
    }
    try {
      await apiClient.delete<void>(
        `/conversations/${encodeURIComponent(cleanId)}`,
        { signal },
      );
      cacheInBackground((userId) => localStorage.deleteOfflineConversation(userId, cleanId));
    } catch (err) {
      throw mapChatApiError(err);
    }
  },

  async askQuestion(
    conversationId: string,
    input: {
      question: string;
      spaceIds?: string[];
      /** Idempotency key (#289): the same key in the same conversation never stores a second question. */
      clientRequestId?: string;
      signal?: AbortSignal;
    },
  ): Promise<ConversationMessage> {
    const question = normalizeQuestionInput(input.question);
    if (!question) {
      throw new ChatServiceError("validation", "Question cannot be empty", { status: 400 });
    }
    const spaceIds = normalizeSpaceIds(input.spaceIds);

    try {
      const created = await apiClient.post<ConversationMessage>(
        `/conversations/${encodeURIComponent(conversationId)}/messages`,
        {
          question,
          ...(spaceIds ? { spaceIds } : {}),
          ...(input.clientRequestId ? { clientRequestId: input.clientRequestId } : {}),
        },
        { signal: input.signal },
      );
      if (created.status === "done") cacheCompletedConversation(conversationId);
      return created;
    } catch (err) {
      throw mapChatApiError(err);
    }
  },

  /**
   * Asks a question and follows the answer as it streams (#259, `POST /conversations/:id/messages/stream`).
   *
   * `onStart` fires once the question and the pending answer are stored (the message id is then known) and `onDelta`
   * for every piece of text. The returned outcome tells the caller what to do next, so the polling fallback is
   * decided in one place (`decideStreamFallback`):
   * - `done`: the `final` message, the same payload `GET .../status` returns (citations, not-enough-evidence);
   * - `error`: the answer failed or the request was refused: show it with the Retry button;
   * - `poll`: the connection dropped after `start`: poll that message, the server keeps generating and stores it;
   * - `ask_and_poll`: nothing was created (streaming unsupported, failure before `start`): use `askQuestion`;
   * - `stopped`: the caller aborted. The server is not told: it finishes and stores the answer.
   */
  async askQuestionStream(
    conversationId: string,
    input: {
      question: string;
      spaceIds?: string[];
      clientRequestId?: string;
      signal?: AbortSignal;
      onStart?: (start: { messageId: string; userMessageId: string }) => void;
      onDelta?: (text: string) => void;
    },
  ): Promise<AnswerStreamOutcome> {
    const question = normalizeQuestionInput(input.question);
    if (!question) {
      throw new ChatServiceError("validation", "Question cannot be empty", { status: 400 });
    }
    const spaceIds = normalizeSpaceIds(input.spaceIds);

    let messageId: string | null = null;
    const failure = (reason: StreamFailureReason, error: unknown): AnswerStreamOutcome => {
      const status = error instanceof ApiError ? error.status : undefined;
      const action = decideStreamFallback({ started: messageId !== null, messageId, reason, status });
      if (action === "stop") return { kind: "stopped", messageId };
      if (action === "poll" && messageId) return { kind: "poll", messageId };
      if (action === "ask_and_poll") return { kind: "ask_and_poll" };
      return { kind: "error", error: mapChatApiError(error), messageId };
    };

    try {
      const clientRequestId = input.clientRequestId?.trim() || undefined;
      const events = apiClient.stream(`/conversations/${encodeURIComponent(conversationId)}/messages/stream`, {
        body: {
          question,
          ...(spaceIds ? { spaceIds } : {}),
          ...(clientRequestId ? { clientRequestId } : {}),
        },
        signal: input.signal,
      });
      for await (const sse of events) {
        const event = parseAnswerStreamEvent(sse);
        if (!event) continue;
        if (event.type === "start") {
          messageId = event.messageId;
          input.onStart?.({ messageId: event.messageId, userMessageId: event.userMessageId });
        } else if (event.type === "delta") {
          input.onDelta?.(event.text);
        } else if (event.type === "final") {
          if (event.message.status === "failed") {
            return failure(
              "error_event",
              new ChatServiceError("generation_failed", "Answer generation failed", { serverCode: null }),
            );
          }
          cacheCompletedConversation(conversationId);
          return { kind: "done", message: event.message, messageId: event.message.id || messageId };
        } else {
          return failure(
            "error_event",
            new ChatServiceError("generation_failed", event.message || "Answer generation failed", {
              serverCode: event.code,
            }),
          );
        }
      }
      // The server closed the connection without `final` or `error`.
      return failure("connection", new ApiError("The answer stream ended early.", { isNetworkError: true }));
    } catch (err) {
      if (input.signal?.aborted) return failure("aborted", err);
      if (err instanceof ApiError) {
        if (err.code === "ABORTED") return failure("aborted", err);
        if (err.code === STREAM_UNSUPPORTED_CODE) return failure("unsupported", err);
        if (err.status > 0) return failure("http_status", err);
      }
      return failure("connection", err);
    }
  },

  async getMessageStatus(
    conversationId: string,
    messageId: string,
    signal?: AbortSignal,
  ): Promise<MessageGenerationStatusResult> {
    try {
      return await apiClient.get<MessageGenerationStatusResult>(
        `/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/status`,
        { signal },
      );
    } catch (err) {
      throw mapChatApiError(err);
    }
  },

  async pollMessageUntilDone(options: {
    conversationId: string;
    messageId: string;
    signal?: AbortSignal;
    onStatus?: (status: MessageGenerationStatusResult) => void;
    pollIntervalMs?: number;
    maxWaitMs?: number;
  }): Promise<ConversationMessage> {
    const intervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    const maxWaitMs = options.maxWaitMs ?? DEFAULT_MAX_POLL_WAIT_MS;
    const deadline = Date.now() + maxWaitMs;

    while (Date.now() < deadline) {
      if (options.signal?.aborted) {
        throw new ChatServiceError("aborted", "Polling aborted");
      }

      const statusRes = await this.getMessageStatus(
        options.conversationId,
        options.messageId,
        options.signal,
      );
      options.onStatus?.(statusRes);

      if (statusRes.status === "done") {
        if (statusRes.answer) {
          cacheCompletedConversation(options.conversationId);
          return statusRes.answer;
        }
        const detail = await this.getConversation(options.conversationId, options.signal);
        const match = detail.messages.find((m) => m.id === options.messageId);
        if (match) {
          return match;
        }
        throw new ChatServiceError("server", "Completed message payload missing");
      }

      if (statusRes.status === "failed") {
        throw new ChatServiceError(
          "generation_failed",
          statusRes.errorCode
            ? `Answer generation failed (${statusRes.errorCode})`
            : "Answer generation failed",
          { serverCode: statusRes.errorCode ?? null },
        );
      }

      await abortableDelay(intervalMs, options.signal);
    }

    throw new ChatServiceError(
      "timeout",
      "Answer generation timed out. Please try again.",
    );
  },

  async listSavedAnswers(
    query: { page?: number; limit?: number } = {},
    signal?: AbortSignal,
  ): Promise<PaginatedSavedAnswers> {
    const params = new URLSearchParams();
    if (query.page && query.page >= 1) params.set("page", String(query.page));
    if (query.limit && query.limit >= 1) params.set("limit", String(Math.min(100, query.limit)));
    const qs = params.toString();
    const path = qs ? `/conversations/saved-answers?${qs}` : "/conversations/saved-answers";
    const cacheable = !query.page || query.page === 1;
    try {
      const res = await apiClient.get<PaginatedSavedAnswers>(path, { signal });
      if (cacheable) {
        cacheInBackground((userId) => localStorage.saveSavedAnswers(userId, res.data));
      }
      return res;
    } catch (err) {
      const mapped = mapChatApiError(err);
      const userId = getOfflineOwner();
      if (userId && cacheable && shouldFallbackToCache(mapped)) {
        const cached = await localStorage.getOfflineSavedAnswers(userId).catch(() => []);
        if (cached.length > 0) return singlePage(cached, query.limit);
      }
      throw mapped;
    }
  },

  async saveAnswer(messageId: string, signal?: AbortSignal): Promise<SavedAnswer> {
    const cleanId = messageId.trim();
    if (!cleanId) {
      throw new ChatServiceError("validation", "Missing message ID", { status: 400 });
    }
    try {
      const saved = await apiClient.post<SavedAnswer>(
        "/conversations/saved-answers",
        { messageId: cleanId },
        { signal },
      );
      cacheInBackground((userId) => localStorage.upsertSavedAnswer(userId, saved));
      return saved;
    } catch (err) {
      throw mapChatApiError(err);
    }
  },

  async removeSavedAnswer(savedAnswerId: string, signal?: AbortSignal): Promise<void> {
    const cleanId = savedAnswerId.trim();
    if (!cleanId) {
      throw new ChatServiceError("validation", "Missing saved answer ID", { status: 400 });
    }
    try {
      await apiClient.delete<void>(
        `/conversations/saved-answers/${encodeURIComponent(cleanId)}`,
        { signal },
      );
      cacheInBackground((userId) => localStorage.deleteOfflineSavedAnswer(userId, cleanId));
    } catch (err) {
      throw mapChatApiError(err);
    }
  },

  async createShareLink(
    conversationId: string,
    messageId: string,
    signal?: AbortSignal,
  ): Promise<ShareAnswerResult> {
    const cleanConv = conversationId.trim();
    const cleanMsg = messageId.trim();
    if (!cleanConv || !cleanMsg) {
      throw new ChatServiceError("validation", "Missing conversation or message ID", {
        status: 400,
      });
    }
    try {
      return await apiClient.post<ShareAnswerResult>(
        `/conversations/${encodeURIComponent(cleanConv)}/messages/${encodeURIComponent(cleanMsg)}/share`,
        undefined,
        { signal },
      );
    } catch (err) {
      throw mapChatApiError(err);
    }
  },

  async reportAnswer(
    input: {
      messageId: string;
      reason: ReportReason;
      feedback?: string;
    },
    signal?: AbortSignal,
  ): Promise<AnswerReport> {
    const cleanMsg = input.messageId.trim();
    if (!cleanMsg || !isValidReportReason(input.reason)) {
      throw new ChatServiceError("validation", "Invalid report parameters", { status: 400 });
    }
    const cleanFeedback = normalizeReportFeedback(input.feedback);
    try {
      return await apiClient.post<AnswerReport>(
        "/conversations/reports",
        {
          messageId: cleanMsg,
          reason: input.reason,
          ...(cleanFeedback ? { feedback: cleanFeedback } : {}),
        },
        { signal },
      );
    } catch (err) {
      throw mapChatApiError(err);
    }
  },
};
