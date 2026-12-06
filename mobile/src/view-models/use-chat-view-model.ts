import {
  createStreamingStore,
  type AnswerReportSubmitResult,
  type ChatContextValue,
  type ChatMessage,
  type ChatSpaceFilterState,
} from "@/components/chat";
import { useI18n, type AppTranslations } from "@/i18n";
import type { ConversationMessage, ReportReason } from "@/models/chat";
import type { Space } from "@/models/space";
import {
  ChatServiceError,
  apiClient,
  conversationService,
  loadHapticFeedback,
  mapChatApiError,
  normalizeQuestionInput,
} from "@/services";
import {
  buildAllSpacesFilter,
  formatAnswerForCopy,
  formatAnswerForShare,
  isValidReportReason,
  normalizeAssistantEvidence,
  normalizeConversationTitle,
  normalizeReportFeedback,
} from "@/utils/chat-helpers";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, Share } from "react-native";
import { useAppSession } from "./app-session-context";
import { useDrawer } from "./drawer-context";

function triggerHaptic(type: "send" | "success" | "error") {
  if (Platform.OS === "web") return;
  void loadHapticFeedback()
    .then((enabled) => {
      if (enabled === false) return;
      if (type === "send") {
        return Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      }
      if (type === "success") {
        return Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      }
      return Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
    })
    .catch(() => {});
}

function formatChatErrorMessage(
  err: ChatServiceError,
  translations: AppTranslations,
): string {
  switch (err.code) {
    case "unauthorized":
      return translations.chat.errorUnauthorized;
    case "forbidden":
      return translations.chat.errorForbidden;
    case "not_found":
      return translations.chat.errorNotFound;
    case "timeout":
      return translations.chat.errorTimeout;
    case "network":
      return translations.chat.errorNetwork;
    case "validation":
      return translations.chat.errorValidation;
    case "generation_failed":
      return translations.chat.errorGeneration;
    default:
      return err.message || translations.chat.errorGeneration;
  }
}

function mapConversationMessageToChatMessage(
  msg: ConversationMessage,
  spaceName?: string | null,
): ChatMessage {
  const evidence = normalizeAssistantEvidence({
    content: msg.content,
    notEnoughEvidence: msg.notEnoughEvidence,
    citations: msg.citations,
  });
  return {
    id: msg.id,
    conversationId: msg.conversationId,
    role: msg.role === "user" ? "user" : "assistant",
    content: evidence.content,
    status: msg.status,
    spaceName,
    notEnoughEvidence: evidence.notEnoughEvidence,
    citations: evidence.citations,
    modelUsed: msg.modelUsed,
  };
}

function createLocalMessageId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

async function copyFormattedAnswer(msg: ChatMessage): Promise<void> {
  const text = formatAnswerForCopy({
    content: msg.content,
    citations: msg.citations,
    notEnoughEvidence: msg.notEnoughEvidence,
  });
  if (!text) return;
  await Clipboard.setStringAsync(text);
}

async function presentSystemShareSheet(
  text: string,
): Promise<"shared" | "copied" | "cancelled"> {
  if (!text) return "cancelled";
  if (Platform.OS === "web") {
    const nav =
      typeof navigator !== "undefined"
        ? (navigator as { share?: (data: { text?: string }) => Promise<void> })
        : null;
    if (nav?.share) {
      try {
        await nav.share({ text });
        return "shared";
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") {
          return "cancelled";
        }
      }
    }
    await Clipboard.setStringAsync(text);
    return "copied";
  }

  const result = await Share.share({ message: text });
  if (result.action === Share.dismissedAction) {
    return "cancelled";
  }
  return "shared";
}

function useCopiedFeedbackState() {
  const [copiedMessageId, setCopiedMessageId] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearCopiedFeedback = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setCopiedMessageId(null);
  }, []);

  const markCopied = useCallback((messageId: string) => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
    }
    setCopiedMessageId(messageId);
    timerRef.current = setTimeout(() => {
      setCopiedMessageId((current) => (current === messageId ? null : current));
      timerRef.current = null;
    }, 2200);
  }, []);

  useEffect(() => {
    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
      }
    };
  }, []);

  return { copiedMessageId, markCopied, clearCopiedFeedback };
}

export function useChatPermissionsViewModel() {
  const {
    isAuthenticated,
    canImportDocuments,
    canSendMessages,
    canSaveAnswers,
    canReportAnswers,
  } = useAppSession();
  return {
    // Preserve template "+" attachment trigger until #132 authentication is active.
    canAccessAttachments: !isAuthenticated || canImportDocuments,
    canSendMessages: !isAuthenticated || canSendMessages,
    canSaveAnswers: !isAuthenticated || canSaveAnswers,
    canReportAnswers: !isAuthenticated || canReportAnswers,
  };
}

export function useOrviaChatViewModel(options: { initialSpaceId?: string } = {}): ChatContextValue {
  const {
    user,
    isAuthenticated,
    isReady: isSessionReady,
    canSendMessages,
    canSaveAnswers,
    canReportAnswers,
    refreshSession,
  } = useAppSession();
  const { newChatNonce } = useDrawer();
  const { translations } = useI18n();

  const [input, setInput] = useState("");
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [isGenerating, setIsGenerating] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const cleanInitialSpaceId = options.initialSpaceId?.trim() || null;
  const [selectionOverride, setSelectionOverride] = useState<{
    forInitial: string | null;
    value: string | null;
  } | null>(null);
  const [spacesReloadNonce, setSpacesReloadNonce] = useState(0);
  const { copiedMessageId, markCopied, clearCopiedFeedback } =
    useCopiedFeedbackState();
  const [savingMessageIds, setSavingMessageIds] = useState<string[]>([]);
  const [sharingMessageIds, setSharingMessageIds] = useState<string[]>([]);
  const savingIdsRef = useRef<Set<string>>(new Set());
  const sharingIdsRef = useRef<Set<string>>(new Set());

  const fetchKey =
    isSessionReady && isAuthenticated ? `auth:${spacesReloadNonce}` : null;
  const [spacesState, setSpacesState] = useState<{
    key: string | null;
    spaces: Space[];
    error: string | null;
    isComplete: boolean;
  }>({ key: null, spaces: [], error: null, isComplete: false });

  const streamingStore = useMemo(() => createStreamingStore(), []);
  const conversationIdRef = useRef<string | null>(null);
  const isGeneratingRef = useRef(false);
  const sessionEpochRef = useRef(0);
  const activeRequestAbortRef = useRef<AbortController | null>(null);
  const lastHandledNewChatRef = useRef(newChatNonce);
  const prevUserIdRef = useRef<string | null>(user?.id ?? null);

  const canSend = !isAuthenticated || canSendMessages;
  const canSave = !isAuthenticated || canSaveAnswers;
  const canReport = !isAuthenticated || canReportAnswers;

  const spaces = useMemo(
    () => (fetchKey ? spacesState.spaces : []),
    [fetchKey, spacesState.spaces],
  );
  const spacesLoading = Boolean(fetchKey && spacesState.key !== fetchKey);
  const spaceError = fetchKey ? spacesState.error : null;

  const rawSelectedSpaceId =
    selectionOverride && selectionOverride.forInitial === cleanInitialSpaceId
      ? selectionOverride.value
      : cleanInitialSpaceId;

  const selectedSpaceId = useMemo(() => {
    if (!rawSelectedSpaceId) return null;
    if (
      fetchKey &&
      spacesState.key === fetchKey &&
      spacesState.isComplete &&
      !spacesState.spaces.some((s) => s.id === rawSelectedSpaceId)
    ) {
      return null;
    }
    return rawSelectedSpaceId;
  }, [rawSelectedSpaceId, fetchKey, spacesState]);

  // Load authorized spaces whenever session becomes ready or refreshed.
  useEffect(() => {
    if (!fetchKey) return;

    const controller = new AbortController();
    let active = true;

    conversationService
      .listAuthorizedSpaces({ limit: 100 }, controller.signal)
      .then((res) => {
        if (!active) return;
        setSpacesState({
          key: fetchKey,
          spaces: res.data,
          error: null,
          isComplete: res.total <= res.data.length,
        });
      })
      .catch((err) => {
        if (!active) return;
        const mapped = mapChatApiError(err);
        if (mapped.code === "aborted") return;
        let nextError: string;
        if (mapped.code === "unauthorized") {
          nextError = translations.chat.errorUnauthorized;
        } else if (mapped.code === "forbidden") {
          nextError = translations.chat.errorForbiddenSpaces;
        } else {
          nextError = translations.chat.spacesError;
        }
        setSpacesState((prev) => ({
          key: fetchKey,
          spaces: prev.spaces,
          error: nextError,
          isComplete: false,
        }));
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [
    fetchKey,
    translations.chat.errorUnauthorized,
    translations.chat.errorForbiddenSpaces,
    translations.chat.spacesError,
  ]);

  const startNewChat = useCallback(() => {
    sessionEpochRef.current += 1;
    activeRequestAbortRef.current?.abort();
    activeRequestAbortRef.current = null;
    conversationIdRef.current = null;
    savingIdsRef.current.clear();
    sharingIdsRef.current.clear();
    setSavingMessageIds([]);
    setSharingMessageIds([]);
    clearCopiedFeedback();
    setSelectionOverride(null);
    isGeneratingRef.current = false;
    setIsGenerating(false);
    setMessages([]);
    setError(null);
    streamingStore.set("");
  }, [streamingStore, clearCopiedFeedback]);

  // Clear active conversation if the signed-in user changes or signs out.
  useEffect(() => {
    if (!isSessionReady) return;
    const currentUserId = user?.id ?? null;
    const switchedUser =
      Boolean(prevUserIdRef.current) && prevUserIdRef.current !== currentUserId;
    prevUserIdRef.current = currentUserId;
    if (!switchedUser) return;

    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) {
        startNewChat();
      }
    });
    return () => {
      cancelled = true;
    };
  }, [isSessionReady, user?.id, startNewChat]);

  useEffect(() => {
    if (newChatNonce !== lastHandledNewChatRef.current) {
      lastHandledNewChatRef.current = newChatNonce;
      let cancelled = false;
      void Promise.resolve().then(() => {
        if (!cancelled) {
          startNewChat();
        }
      });
      return () => {
        cancelled = true;
      };
    }
  }, [newChatNonce, startNewChat]);

  useEffect(() => {
    return () => {
      activeRequestAbortRef.current?.abort();
    };
  }, []);

  const refreshSpaces = useCallback(() => {
    if (!isAuthenticated) {
      void refreshSession().finally(() => {
        setSpacesReloadNonce((n) => n + 1);
      });
      return;
    }
    setSpacesReloadNonce((n) => n + 1);
  }, [isAuthenticated, refreshSession]);

  const selectSpace = useCallback(
    (spaceId: string | null) => {
      setSelectionOverride({ forInitial: cleanInitialSpaceId, value: spaceId });
      setError(null);
    },
    [cleanInitialSpaceId],
  );

  const selectedSpace = useMemo(
    () => spaces.find((s) => s.id === selectedSpaceId) ?? null,
    [spaces, selectedSpaceId],
  );

  const runTurn = useCallback(
    async (
      rawQuestion: string,
      existingAssistantId?: string,
      runOpts?: { overrideSpaceId?: string | null },
    ) => {
      const question = normalizeQuestionInput(rawQuestion);
      if (!question || isGeneratingRef.current) return;

      if (isAuthenticated && !canSendMessages) {
        setError(new Error(translations.chat.permissionBlocked));
        return;
      }

      isGeneratingRef.current = true;
      setIsGenerating(true);
      setError(null);
      streamingStore.set("");
      triggerHaptic("send");

      const controller = new AbortController();
      activeRequestAbortRef.current = controller;
      const epoch = sessionEpochRef.current;

      const activeSpaceId =
        runOpts && "overrideSpaceId" in runOpts
          ? (runOpts.overrideSpaceId ?? null)
          : selectedSpaceId;
      const activeSpaceName =
        spaces.find((s) => s.id === activeSpaceId)?.name ?? null;
      const assistantId = existingAssistantId ?? createLocalMessageId("assistant");

      if (existingAssistantId) {
        setMessages((prev) =>
          prev.map((m) =>
            m.id === existingAssistantId
              ? {
                  ...m,
                  content: "",
                  status: "pending",
                  errorMessage: null,
                  notEnoughEvidence: false,
                  citations: [],
                  spaceName: activeSpaceName,
                }
              : m,
          ),
        );
      } else {
        const userMessage: ChatMessage = {
          id: createLocalMessageId("user"),
          role: "user",
          content: question,
          status: "done",
          spaceName: activeSpaceName,
        };
        const assistantPlaceholder: ChatMessage = {
          id: assistantId,
          clientKey: assistantId,
          role: "assistant",
          content: "",
          status: "pending",
          retryQuestion: question,
          spaceName: activeSpaceName,
        };
        setMessages((prev) => [...prev, userMessage, assistantPlaceholder]);
        setInput("");
      }

      try {
        // Refresh session automatically if user is unauthenticated or session was still bootstrapping.
        let currentUser = user;
        if (!isAuthenticated || !currentUser) {
          currentUser = await refreshSession();
        }
        if (epoch !== sessionEpochRef.current || controller.signal.aborted) return;

        if (!currentUser) {
          throw new ChatServiceError("unauthorized", translations.chat.errorUnauthorized);
        }

        let availableSpaces = spaces;
        if (!activeSpaceId && availableSpaces.length === 0) {
          const loaded = await conversationService.listAuthorizedSpaces(
            { limit: 100 },
            controller.signal,
          );
          if (epoch !== sessionEpochRef.current || controller.signal.aborted) return;
          availableSpaces = loaded.data;
          setSpacesState({
            key: fetchKey ?? "auth:0",
            spaces: loaded.data,
            error: null,
            isComplete: loaded.total <= loaded.data.length,
          });
        }

        const targetSpaceId = activeSpaceId ?? availableSpaces[0]?.id;
        if (!targetSpaceId) {
          throw new ChatServiceError("validation", translations.chat.errorNoSpaces);
        }

        const spaceIds = buildAllSpacesFilter(
          activeSpaceId,
          availableSpaces.map((s) => s.id),
        );

        let convId = conversationIdRef.current;
        if (!convId) {
          const createdConv = await conversationService.createConversation({
            userId: currentUser.id,
            spaceId: targetSpaceId,
            title: normalizeConversationTitle(question).slice(0, 80) || question.slice(0, 80),
            signal: controller.signal,
          });
          if (epoch !== sessionEpochRef.current || controller.signal.aborted) return;
          convId = createdConv.id;
          conversationIdRef.current = convId;
        }

        const createdMsg = await conversationService.askQuestion(convId, {
          question,
          spaceIds,
          signal: controller.signal,
        });
        if (epoch !== sessionEpochRef.current || controller.signal.aborted) return;

        let finalAnswer: ConversationMessage;
        if (createdMsg.status === "done") {
          finalAnswer = createdMsg;
        } else if (createdMsg.status === "failed") {
          throw new ChatServiceError("generation_failed", translations.chat.errorGeneration);
        } else {
          setMessages((prev) =>
            prev.map((m) =>
              m.id === assistantId ? { ...m, status: createdMsg.status } : m,
            ),
          );

          finalAnswer = await conversationService.pollMessageUntilDone({
            conversationId: convId,
            messageId: createdMsg.id,
            signal: controller.signal,
            onStatus: (statusRes) => {
              if (epoch !== sessionEpochRef.current || controller.signal.aborted) return;
              if (statusRes.status === "pending" || statusRes.status === "generating") {
                setMessages((prev) =>
                  prev.map((m) =>
                    m.id === assistantId && m.status !== statusRes.status
                      ? { ...m, status: statusRes.status }
                      : m,
                  ),
                );
              }
            },
          });
        }

        if (epoch !== sessionEpochRef.current || controller.signal.aborted) return;

        const completed = mapConversationMessageToChatMessage(finalAnswer, activeSpaceName);
        setMessages((prev) =>
          prev.map((m) =>
            m.id === assistantId
              ? {
                  ...completed,
                  id: finalAnswer.id || assistantId,
                  conversationId: completed.conversationId || convId,
                  clientKey: m.clientKey ?? assistantId,
                  retryQuestion: m.retryQuestion ?? question,
                  status: "done",
                }
              : m,
          ),
        );
        triggerHaptic("success");
      } catch (err) {
        if (epoch !== sessionEpochRef.current || controller.signal.aborted) return;
        const mapped = mapChatApiError(err);
        if (mapped.code === "aborted") return;
        if (mapped.code === "not_found") {
          conversationIdRef.current = null;
        }
        const message = formatChatErrorMessage(mapped, translations);
        setMessages((prev) =>
          prev.map((m) =>
            m.id === assistantId
              ? {
                  ...m,
                  status: "failed",
                  errorMessage: message,
                  retryQuestion: question,
                }
              : m,
          ),
        );
        triggerHaptic("error");
      } finally {
        if (activeRequestAbortRef.current === controller) {
          activeRequestAbortRef.current = null;
        }
        if (epoch === sessionEpochRef.current) {
          isGeneratingRef.current = false;
          setIsGenerating(false);
        }
      }
    },
    [
      isAuthenticated,
      canSendMessages,
      user,
      refreshSession,
      streamingStore,
      translations,
      selectedSpaceId,
      spaces,
      fetchKey,
    ],
  );

  const onSend = useCallback(() => {
    void runTurn(input);
  }, [input, runTurn]);

  const onRetryMessage = useCallback(
    (messageId: string) => {
      const target = messages.find((m) => m.id === messageId && m.status === "failed");
      if (!target?.retryQuestion) return;
      void runTurn(target.retryQuestion, messageId);
    },
    [messages, runTurn],
  );

  const onSearchAllSpaces = useCallback(
    (question: string) => {
      if (isGeneratingRef.current) return;
      setSelectionOverride({ forInitial: cleanInitialSpaceId, value: null });
      setError(null);
      void runTurn(question, undefined, { overrideSpaceId: null });
    },
    [cleanInitialSpaceId, runTurn],
  );

  const onDismissError = useCallback(() => {
    setError(null);
  }, []);

  const onCopyMessage = useCallback(
    (messageId: string) => {
      const target = messages.find(
        (m) => m.id === messageId && m.role === "assistant" && (!m.status || m.status === "done"),
      );
      if (!target?.content) return;
      void copyFormattedAnswer(target)
        .then(() => {
          markCopied(messageId);
          triggerHaptic("send");
        })
        .catch(() => {
          setError(new Error(translations.chat.copyFailed));
          triggerHaptic("error");
        });
    },
    [messages, markCopied, translations.chat.copyFailed],
  );

  const onToggleSaveMessage = useCallback(
    (messageId: string) => {
      if (savingIdsRef.current.has(messageId)) return;
      const target = messages.find(
        (m) => m.id === messageId && m.role === "assistant" && m.status === "done",
      );
      if (!target) return;

      if (isAuthenticated && !canSaveAnswers) {
        setError(new Error(translations.chat.savePermissionBlocked));
        return;
      }

      savingIdsRef.current.add(messageId);
      setSavingMessageIds(Array.from(savingIdsRef.current));
      setError(null);
      const epoch = sessionEpochRef.current;

      const run = async () => {
        let currentUser = user;
        if (!isAuthenticated || !currentUser) {
          currentUser = await refreshSession();
        }
        if (!currentUser) {
          throw new ChatServiceError("unauthorized", translations.chat.errorUnauthorized);
        }

        if (target.savedAnswerId) {
          await conversationService.removeSavedAnswer(target.savedAnswerId);
          if (epoch !== sessionEpochRef.current) return;
          setMessages((prev) =>
            prev.map((m) =>
              m.id === messageId ? { ...m, savedAnswerId: null } : m,
            ),
          );
        } else {
          const saved = await conversationService.saveAnswer(target.id);
          if (epoch !== sessionEpochRef.current) return;
          setMessages((prev) =>
            prev.map((m) =>
              m.id === messageId ? { ...m, savedAnswerId: saved.id } : m,
            ),
          );
        }
        triggerHaptic("success");
      };

      void run()
        .catch((err) => {
          if (epoch !== sessionEpochRef.current) return;
          const mapped = mapChatApiError(err);
          setError(new Error(formatChatErrorMessage(mapped, translations)));
          triggerHaptic("error");
        })
        .finally(() => {
          if (epoch !== sessionEpochRef.current) return;
          savingIdsRef.current.delete(messageId);
          setSavingMessageIds(Array.from(savingIdsRef.current));
        });
    },
    [
      messages,
      isAuthenticated,
      canSaveAnswers,
      user,
      refreshSession,
      translations,
    ],
  );

  const onShareMessage = useCallback(
    (messageId: string) => {
      if (sharingIdsRef.current.has(messageId)) return;
      const target = messages.find(
        (m) => m.id === messageId && m.role === "assistant" && m.status === "done",
      );
      if (!target) return;

      sharingIdsRef.current.add(messageId);
      setSharingMessageIds(Array.from(sharingIdsRef.current));
      setError(null);
      const epoch = sessionEpochRef.current;

      const run = async () => {
        let currentUser = user;
        if (!isAuthenticated || !currentUser) {
          currentUser = await refreshSession();
        }
        if (!currentUser) {
          throw new ChatServiceError("unauthorized", translations.chat.errorUnauthorized);
        }

        const convId = target.conversationId ?? conversationIdRef.current;
        if (!convId) {
          throw new ChatServiceError("not_found", translations.chat.errorNotFound);
        }

        const shareResult = await conversationService.createShareLink(convId, target.id);
        if (epoch !== sessionEpochRef.current) return;

        const shareText = formatAnswerForShare({
          content: target.content,
          citations: target.citations,
          notEnoughEvidence: target.notEnoughEvidence,
          shareResult,
          apiBaseUrl: apiClient.getBaseUrl(),
        });
        const outcome = await presentSystemShareSheet(shareText);
        if (epoch !== sessionEpochRef.current) return;
        if (outcome === "copied") {
          markCopied(messageId);
        }
        if (outcome !== "cancelled") {
          triggerHaptic("send");
        }
      };

      void run()
        .catch((err) => {
          if (epoch !== sessionEpochRef.current) return;
          const mapped = mapChatApiError(err);
          const msg =
            mapped.code === "server" && mapped.status === undefined
              ? translations.chat.shareFailed
              : formatChatErrorMessage(mapped, translations);
          setError(new Error(msg));
          triggerHaptic("error");
        })
        .finally(() => {
          if (epoch !== sessionEpochRef.current) return;
          sharingIdsRef.current.delete(messageId);
          setSharingMessageIds(Array.from(sharingIdsRef.current));
        });
    },
    [messages, user, isAuthenticated, refreshSession, translations, markCopied],
  );

  const onReportMessage = useCallback(
    async (
      messageId: string,
      reason: ReportReason,
      feedback?: string,
    ): Promise<AnswerReportSubmitResult> => {
      const target = messages.find(
        (m) => m.id === messageId && m.role === "assistant" && m.status === "done",
      );
      if (!target) {
        return { ok: false, error: translations.chat.errorNotFound };
      }

      if (target.reported) {
        return { ok: true };
      }

      if (!isValidReportReason(reason)) {
        return { ok: false, error: translations.chat.errorValidation };
      }

      if (isAuthenticated && !canReportAnswers) {
        return { ok: false, error: translations.chat.reportPermissionBlocked };
      }

      const epoch = sessionEpochRef.current;
      try {
        let currentUser = user;
        if (!isAuthenticated || !currentUser) {
          currentUser = await refreshSession();
        }
        if (!currentUser) {
          return { ok: false, error: translations.chat.errorUnauthorized };
        }

        await conversationService.reportAnswer({
          messageId: target.id,
          reason,
          feedback: normalizeReportFeedback(feedback),
        });
        if (epoch !== sessionEpochRef.current) {
          return { ok: true };
        }
        setMessages((prev) =>
          prev.map((m) => (m.id === messageId ? { ...m, reported: true } : m)),
        );
        triggerHaptic("success");
        return { ok: true };
      } catch (err) {
        const mapped = mapChatApiError(err);
        triggerHaptic("error");
        return {
          ok: false,
          error: formatChatErrorMessage(mapped, translations),
        };
      }
    },
    [messages, isAuthenticated, canReportAnswers, user, refreshSession, translations],
  );

  const spaceFilter = useMemo<ChatSpaceFilterState>(
    () => ({
      spaces,
      selectedSpaceId,
      selectedSpace,
      isLoading: spacesLoading,
      error: spaceError,
      requiresAuth: !isAuthenticated,
      selectSpace,
      refreshSpaces,
    }),
    [
      spaces,
      selectedSpaceId,
      selectedSpace,
      spacesLoading,
      spaceError,
      isAuthenticated,
      selectSpace,
      refreshSpaces,
    ],
  );

  return {
    messages,
    input,
    setInput,
    isGenerating,
    canSend,
    canSave,
    canReport,
    copiedMessageId,
    savingMessageIds,
    sharingMessageIds,
    onSend,
    onRetryMessage,
    onSearchAllSpaces,
    onCopyMessage,
    onToggleSaveMessage,
    onShareMessage,
    onReportMessage,
    onNewChat: startNewChat,
    streamingStore,
    error,
    onDismissError,
    spaceFilter,
  };
}

export const useAiChatViewModel = useOrviaChatViewModel;
