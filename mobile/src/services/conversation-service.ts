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
import { apiClient } from "./api";
import { localStorage } from "./storage";

export {
  ChatServiceError,
  QUESTION_MAX_LENGTH,
  QUESTION_MAX_SPACES,
  mapChatApiError,
  normalizeQuestionInput,
  normalizeSpaceIds,
  type ChatServiceErrorCode,
};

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
    const params = new URLSearchParams();
    if (query.page && query.page >= 1) params.set("page", String(query.page));
    if (query.limit && query.limit >= 1) params.set("limit", String(Math.min(100, query.limit)));
    const trimmedSearch = query.search?.trim().slice(0, 100);
    if (trimmedSearch) params.set("search", trimmedSearch);
    if (query.schoolId?.trim()) params.set("schoolId", query.schoolId.trim());

    const qs = params.toString();
    const path = qs ? `/documents/spaces?${qs}` : "/documents/spaces";

    try {
      const res = await apiClient.get<PaginatedSpaces>(path, { signal });
      if (!trimmedSearch && (!query.page || query.page === 1)) {
        void localStorage.saveCachedSpaces(res.data).catch(() => {});
      }
      return res;
    } catch (err) {
      throw mapChatApiError(err);
    }
  },

  async listConversations(
    query: ListConversationsQuery = {},
    signal?: AbortSignal,
  ): Promise<PaginatedConversations> {
    const qs = buildListConversationsSearchParams(query);
    const path = qs ? `/conversations?${qs}` : "/conversations";
    try {
      return await apiClient.get<PaginatedConversations>(path, { signal });
    } catch (err) {
      throw mapChatApiError(err);
    }
  },

  async createConversation(input: {
    userId: string;
    spaceId: string;
    title: string;
    signal?: AbortSignal;
  }): Promise<Conversation> {
    const cleanTitle = normalizeConversationTitle(input.title) || "New conversation";
    try {
      return await apiClient.post<Conversation>(
        "/conversations",
        {
          userId: input.userId,
          spaceId: input.spaceId,
          title: cleanTitle,
        },
        { signal: input.signal },
      );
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
      return await apiClient.get<ConversationDetail>(
        `/conversations/${encodeURIComponent(cleanId)}`,
        { signal },
      );
    } catch (err) {
      throw mapChatApiError(err);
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
      return await apiClient.patch<Conversation>(
        `/conversations/${encodeURIComponent(cleanId)}`,
        { title: cleanTitle },
        { signal },
      );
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
    } catch (err) {
      throw mapChatApiError(err);
    }
  },

  async askQuestion(
    conversationId: string,
    input: {
      question: string;
      spaceIds?: string[];
      signal?: AbortSignal;
    },
  ): Promise<ConversationMessage> {
    const question = normalizeQuestionInput(input.question);
    if (!question) {
      throw new ChatServiceError("validation", "Question cannot be empty", { status: 400 });
    }
    const spaceIds = normalizeSpaceIds(input.spaceIds);

    try {
      return await apiClient.post<ConversationMessage>(
        `/conversations/${encodeURIComponent(conversationId)}/messages`,
        {
          question,
          ...(spaceIds ? { spaceIds } : {}),
        },
        { signal: input.signal },
      );
    } catch (err) {
      throw mapChatApiError(err);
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
    try {
      return await apiClient.get<PaginatedSavedAnswers>(path, { signal });
    } catch (err) {
      throw mapChatApiError(err);
    }
  },

  async saveAnswer(messageId: string, signal?: AbortSignal): Promise<SavedAnswer> {
    const cleanId = messageId.trim();
    if (!cleanId) {
      throw new ChatServiceError("validation", "Missing message ID", { status: 400 });
    }
    try {
      return await apiClient.post<SavedAnswer>(
        "/conversations/saved-answers",
        { messageId: cleanId },
        { signal },
      );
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
