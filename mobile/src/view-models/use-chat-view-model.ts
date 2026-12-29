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
  refreshCitationAvailability,
} from "@/utils/chat-helpers";
import { createThrottledText, type ThrottledText } from "@/utils/answer-stream";
import { CAN_SEND_WHILE_OFFLINE } from "@/utils/network-actions";
import { generateUuid } from "@/services/device-id";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AccessibilityInfo, Platform, Share } from "react-native";
import { useAppSession } from "./app-session-context";
import { useDrawer } from "./drawer-context";
import { useNetwork } from "./network-context";
import { useQueuedQuestions } from "./use-queued-questions";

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

/** One spoken announcement when a streamed answer is complete; the deltas themselves are not announced. */
function announceAnswerReady(message: string): void {
  if (!message) return;
  try {
    AccessibilityInfo.announceForAccessibility(message);
  } catch {
    // Announcing is best effort.
  }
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

export function useOrviaChatViewModel(
  options: { initialSpaceId?: string; conversationId?: string } = {},
): ChatContextValue {
  const {
    user,
    isAuthenticated,
    isReady: isSessionReady,
    canSendMessages,
    canSaveAnswers,
    canReportAnswers,
    refreshSession,
  } = useAppSession();
  const {
    newChatNonce,
    activeConversationId,
    setActiveConversationId,
    openConversationRequest,
    notifyConversationsChanged,
  } = useDrawer();
  const { translations } = useI18n();

  const [input, setInput] = useState("");
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [isGenerating, setIsGenerating] = useState(false);
  const [isLoadingHistory, setIsLoadingHistory] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const cleanInitialSpaceId = options.initialSpaceId?.trim() || null;
  const cleanRouteConvId = options.conversationId?.trim() || null;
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

  const currentUserId = user?.id ?? null;
  const fetchKey =
    isSessionReady && isAuthenticated && currentUserId
      ? `${currentUserId}:${spacesReloadNonce}`
      : null;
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
  const stopRequestedRef = useRef(false);
  const lastHandledNewChatRef = useRef(newChatNonce);
  const lastHandledOpenNonceRef = useRef(0);
  const lastRouteConvIdRef = useRef<string | null>(null);
  const prevUserIdRef = useRef<string | null>(user?.id ?? null);
  const spacesRef = useRef<Space[]>([]);
  const pendingReloadConvIdRef = useRef<string | null>(null);
  const [draftResetNonce, setDraftResetNonce] = useState(0);

  const canSend = !isAuthenticated || canSendMessages;
  const canSave = !isAuthenticated || canSaveAnswers;
  const canReport = !isAuthenticated || canReportAnswers;

  const spaces = useMemo(
    () => (fetchKey && spacesState.key === fetchKey ? spacesState.spaces : []),
    [fetchKey, spacesState],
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
    pendingReloadConvIdRef.current = null;
    setDraftResetNonce((n) => n + 1);
    setActiveConversationId(null);
    savingIdsRef.current.clear();
    sharingIdsRef.current.clear();
    setSavingMessageIds([]);
    setSharingMessageIds([]);
    clearCopiedFeedback();
    setSelectionOverride(null);
    stopRequestedRef.current = false;
    isGeneratingRef.current = false;
    setIsGenerating(false);
    setIsLoadingHistory(false);
    setMessages([]);
    setError(null);
    streamingStore.set("");
  }, [setActiveConversationId, streamingStore, clearCopiedFeedback]);

  useEffect(() => {
    spacesRef.current = spaces;
  }, [spaces]);

  const loadConversation = useCallback(
    async (targetId: string) => {
      const cleanId = targetId.trim();
      if (!cleanId) return;

      sessionEpochRef.current += 1;
      const epoch = sessionEpochRef.current;
      activeRequestAbortRef.current?.abort();
      const controller = new AbortController();
      activeRequestAbortRef.current = controller;

      conversationIdRef.current = cleanId;
      pendingReloadConvIdRef.current = null;
      setActiveConversationId(cleanId);
      savingIdsRef.current.clear();
      sharingIdsRef.current.clear();
      setSavingMessageIds([]);
      setSharingMessageIds([]);
      clearCopiedFeedback();
      stopRequestedRef.current = false;
      isGeneratingRef.current = false;
      setIsGenerating(false);
      streamingStore.set("");
      setMessages([]);
      setError(null);
      setIsLoadingHistory(true);

      let historyLoaded = false;
      let resumedGeneration = false;
      let pendingAssistantId: string | null = null;
      let pendingConvSpaceName: string | null = null;

      try {
        let currentUser = user;
        if (!isAuthenticated || !currentUser) {
          currentUser = await refreshSession();
        }
        if (epoch !== sessionEpochRef.current || controller.signal.aborted) return;

        if (!currentUser) {
          throw new ChatServiceError("unauthorized", translations.chat.errorUnauthorized);
        }

        const savedPromise = canSaveAnswers
          ? conversationService
              .listSavedAnswers({ limit: 100 }, controller.signal)
              .catch(() => null)
          : Promise.resolve(null);

        const [detail, savedRes] = await Promise.all([
          conversationService.getConversation(cleanId, controller.signal),
          savedPromise,
        ]);
        if (epoch !== sessionEpochRef.current || controller.signal.aborted) return;

        const savedByMessageId = new Map<string, string>();
        for (const item of savedRes?.data ?? []) {
          if (item.messageId && item.id) {
            savedByMessageId.set(item.messageId, item.id);
          }
        }

        const convSpaceName =
          detail.spaceName ??
          spacesRef.current.find((s) => s.id === detail.spaceId)?.name ??
          null;
        pendingConvSpaceName = convSpaceName;

        setSelectionOverride({
          forInitial: cleanInitialSpaceId,
          value: detail.spaceId ?? null,
        });

        let lastUserPrompt: string | undefined;
        const loadedMessages: ChatMessage[] = [];
        for (const msg of detail.messages ?? []) {
          if (msg.role === "user") {
            lastUserPrompt = msg.content;
            loadedMessages.push({
              id: msg.id,
              conversationId: detail.id,
              role: "user",
              content: msg.content,
              status: "done",
              spaceName: convSpaceName,
            });
            continue;
          }
          if (msg.role === "assistant") {
            const mapped = mapConversationMessageToChatMessage(msg, convSpaceName);
            loadedMessages.push({
              ...mapped,
              conversationId: detail.id,
              savedAnswerId: savedByMessageId.get(msg.id) ?? null,
              retryQuestion: lastUserPrompt,
              errorMessage:
                msg.status === "failed"
                  ? translations.chat.errorGeneration
                  : undefined,
            });
          }
        }

        historyLoaded = true;
        setMessages(loadedMessages);
        setIsLoadingHistory(false);

        const pendingAssistant = [...loadedMessages]
          .reverse()
          .find(
            (m) =>
              m.role === "assistant" &&
              (m.status === "pending" || m.status === "generating"),
          );

        if (pendingAssistant) {
          resumedGeneration = true;
          pendingAssistantId = pendingAssistant.id;
          isGeneratingRef.current = true;
          setIsGenerating(true);

          const finalAnswer = await conversationService.pollMessageUntilDone({
            conversationId: detail.id,
            messageId: pendingAssistant.id,
            signal: controller.signal,
            onStatus: (statusRes) => {
              if (epoch !== sessionEpochRef.current || controller.signal.aborted) return;
              if (statusRes.status === "pending" || statusRes.status === "generating") {
                setMessages((prev) =>
                  prev.map((m) =>
                    m.id === pendingAssistant.id && m.status !== statusRes.status
                      ? { ...m, status: statusRes.status }
                      : m,
                  ),
                );
              }
            },
          });

          if (epoch !== sessionEpochRef.current || controller.signal.aborted) return;

          const completed = mapConversationMessageToChatMessage(
            finalAnswer,
            pendingConvSpaceName,
          );
          setMessages((prev) =>
            prev.map((m) =>
              m.id === pendingAssistant.id
                ? {
                    ...completed,
                    id: finalAnswer.id || pendingAssistant.id,
                    conversationId: completed.conversationId || detail.id,
                    clientKey: m.clientKey ?? pendingAssistant.id,
                    savedAnswerId: m.savedAnswerId ?? null,
                    retryQuestion: m.retryQuestion,
                    status: "done",
                  }
                : m,
            ),
          );
          notifyConversationsChanged();
          triggerHaptic("success");
        }
      } catch (err) {
        if (epoch !== sessionEpochRef.current || controller.signal.aborted) return;
        const mapped = mapChatApiError(err);
        if (mapped.code === "aborted") return;
        const errMessage =
          !historyLoaded && mapped.code === "server" && mapped.status === undefined
            ? translations.chat.errorLoadConversation
            : formatChatErrorMessage(mapped, translations);
        if (historyLoaded && pendingAssistantId) {
          setMessages((prev) =>
            prev.map((m) =>
              m.id === pendingAssistantId
                ? {
                    ...m,
                    status: "failed",
                    errorMessage: errMessage,
                  }
                : m,
            ),
          );
        } else {
          conversationIdRef.current = null;
          setActiveConversationId(null);
          setIsLoadingHistory(false);
        }
        setError(new Error(errMessage));
        triggerHaptic("error");
      } finally {
        if (resumedGeneration && epoch === sessionEpochRef.current) {
          isGeneratingRef.current = false;
          setIsGenerating(false);
        }
        if (activeRequestAbortRef.current === controller) {
          activeRequestAbortRef.current = null;
        }
      }
    },
    [
      setActiveConversationId,
      notifyConversationsChanged,
      clearCopiedFeedback,
      streamingStore,
      user,
      isAuthenticated,
      refreshSession,
      canSaveAnswers,
      cleanInitialSpaceId,
      translations,
    ],
  );

  // Clear open conversation if signed-in user switches or signs out (#144 isolation).
  useEffect(() => {
    if (!isSessionReady) return;
    const currentUserId = user?.id ?? null;
    const switchedUser =
      Boolean(prevUserIdRef.current) && prevUserIdRef.current !== currentUserId;
    prevUserIdRef.current = currentUserId;
    if (!switchedUser) return;

    let cancelled = false;
    lastRouteConvIdRef.current = cleanRouteConvId;
    void Promise.resolve().then(() => {
      if (!cancelled) {
        startNewChat();
      }
    });
    return () => {
      cancelled = true;
    };
  }, [isSessionReady, user?.id, cleanRouteConvId, startNewChat]);

  useEffect(() => {
    if (newChatNonce !== lastHandledNewChatRef.current) {
      lastHandledNewChatRef.current = newChatNonce;
      lastRouteConvIdRef.current = cleanRouteConvId;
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

    if (
      openConversationRequest &&
      openConversationRequest.nonce !== lastHandledOpenNonceRef.current
    ) {
      lastHandledOpenNonceRef.current = openConversationRequest.nonce;
      if (cleanRouteConvId === openConversationRequest.id) {
        lastRouteConvIdRef.current = cleanRouteConvId;
      }
      const targetId = openConversationRequest.id;
      let cancelled = false;
      void Promise.resolve().then(() => {
        if (!cancelled) {
          void loadConversation(targetId);
        }
      });
      return () => {
        cancelled = true;
      };
    }

    if (cleanRouteConvId && cleanRouteConvId !== lastRouteConvIdRef.current) {
      if (!isSessionReady) return;
      lastRouteConvIdRef.current = cleanRouteConvId;
      const targetId = cleanRouteConvId;
      let cancelled = false;
      void Promise.resolve().then(() => {
        if (!cancelled) {
          void loadConversation(targetId);
        }
      });
      return () => {
        cancelled = true;
      };
    }
  }, [
    newChatNonce,
    openConversationRequest,
    cleanRouteConvId,
    isSessionReady,
    startNewChat,
    loadConversation,
  ]);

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

  const loadConversationRef = useRef(loadConversation);
  useEffect(() => {
    loadConversationRef.current = loadConversation;
  }, [loadConversation]);

  // Reload the open chat if a queued question finished sending while an earlier turn was still generating.
  useEffect(() => {
    if (isGenerating) return;
    const pendingId = pendingReloadConvIdRef.current;
    if (!pendingId) return;
    pendingReloadConvIdRef.current = null;
    if (conversationIdRef.current !== null && conversationIdRef.current !== pendingId) return;
    void loadConversationRef.current(pendingId);
  }, [isGenerating]);

  // Questions asked while offline (#289): stored on the device, shown with a mark, sent when the network is back.
  const { isOffline } = useNetwork();
  const queued = useQueuedQuestions({
    conversationId: activeConversationId,
    spaces,
    draftResetKey: draftResetNonce,
    onSentInOpenChat: (sentConversationId) => {
      notifyConversationsChanged();
      if (isGeneratingRef.current) {
        pendingReloadConvIdRef.current = sentConversationId;
        return;
      }
      pendingReloadConvIdRef.current = null;
      void loadConversation(sentConversationId);
    },
  });
  const { queueQuestion } = queued;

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

      if (isOffline && CAN_SEND_WHILE_OFFLINE) {
        const offlineSpaceId =
          runOpts && "overrideSpaceId" in runOpts ? (runOpts.overrideSpaceId ?? null) : selectedSpaceId;
        const stored = await queueQuestion({
          question,
          spaceId: offlineSpaceId,
          conversationId: conversationIdRef.current,
        });
        if (!stored) {
          setError(new Error(translations.chat.errorNoSpaces));
          return;
        }
        if (existingAssistantId) {
          // A failed turn sent again offline: the queue shows the question, so drop the failed pair.
          setMessages((prev) => {
            const at = prev.findIndex((m) => m.id === existingAssistantId);
            if (at < 0) return prev;
            const dropFrom = at > 0 && prev[at - 1].role === "user" ? at - 1 : at;
            return [...prev.slice(0, dropFrom), ...prev.slice(at + 1)];
          });
        } else {
          setInput("");
        }
        return;
      }

      isGeneratingRef.current = true;
      setIsGenerating(true);
      setError(null);
      streamingStore.set("");
      stopRequestedRef.current = false;
      triggerHaptic("send");

      const controller = new AbortController();
      activeRequestAbortRef.current = controller;
      const epoch = sessionEpochRef.current;
      let streamText: ThrottledText | null = null;
      let startedMessageId: string | null = null;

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
            key: fetchKey ?? `${currentUser.id}:0`,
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
          setActiveConversationId(convId);
          notifyConversationsChanged();
        }

        const conversationForTurn = convId;
        const isCurrentTurn = () =>
          epoch === sessionEpochRef.current && !controller.signal.aborted;

        const pollAnswer = (messageId: string) =>
          conversationService.pollMessageUntilDone({
            conversationId: conversationForTurn,
            messageId,
            signal: controller.signal,
            onStatus: (statusRes) => {
              if (!isCurrentTurn()) return;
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

        // One clientRequestId per online turn covers both streaming and polling fallback so a drop
        // before "start" never stores a second copy of the question (#259, #289).
        const messageRequestId = generateUuid();

        // Streaming first (#259). Anything but a final answer or a server error falls back to polling below.
        let finalAnswer: ConversationMessage | null = null;
        let answeredByStream = false;
        let sawFirstDelta = false;
        streamText = createThrottledText((text) => {
          if (isCurrentTurn()) streamingStore.set(text);
        });
        const outcome = await conversationService.askQuestionStream(conversationForTurn, {
          question,
          spaceIds,
          clientRequestId: messageRequestId,
          signal: controller.signal,
          onStart: (start) => {
            startedMessageId = start.messageId;
            if (!isCurrentTurn()) return;
            // The question and the pending answer are stored: retrieval is running.
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId
                  ? { ...m, status: "generating", streamMessageId: start.messageId }
                  : m,
              ),
            );
          },
          onDelta: (text) => {
            if (!isCurrentTurn()) return;
            if (!sawFirstDelta) {
              sawFirstDelta = true;
              // The first words replace the "searching" indicator; later deltas only touch the store.
              setMessages((prev) =>
                prev.map((m) => (m.id === assistantId ? { ...m, status: "streaming" } : m)),
              );
            }
            streamText?.append(text);
          },
        });
        streamText.cancel();
        if (!isCurrentTurn()) return;

        if (outcome.kind === "done") {
          finalAnswer = outcome.message;
          answeredByStream = true;
        } else if (outcome.kind === "error") {
          throw outcome.error;
        } else if (outcome.kind === "stopped") {
          return;
        } else if (outcome.kind === "poll") {
          // The connection dropped after "start": the server keeps generating and stores the answer.
          answeredByStream = true;
          streamingStore.set("");
          setMessages((prev) =>
            prev.map((m) => (m.id === assistantId ? { ...m, status: "generating" } : m)),
          );
          finalAnswer = await pollAnswer(outcome.messageId);
        }

        if (!finalAnswer) {
          // Streaming is not available or failed before "start": the polling flow.
          const createdMsg = await conversationService.askQuestion(conversationForTurn, {
            question,
            spaceIds,
            clientRequestId: messageRequestId,
            signal: controller.signal,
          });
          if (!isCurrentTurn()) return;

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
            finalAnswer = await pollAnswer(createdMsg.id);
          }
        }

        if (!isCurrentTurn()) return;

        // One "completed answer" path for the stream and for polling: same citations, same evidence card, same cache.
        const completedAnswer = finalAnswer;
        const completed = mapConversationMessageToChatMessage(completedAnswer, activeSpaceName);
        setMessages((prev) =>
          prev.map((m) =>
            m.id === assistantId
              ? {
                  ...completed,
                  id: completedAnswer.id || assistantId,
                  conversationId: completed.conversationId || conversationForTurn,
                  clientKey: m.clientKey ?? assistantId,
                  retryQuestion: m.retryQuestion ?? question,
                  status: "done",
                }
              : m,
          ),
        );
        streamingStore.set("");
        notifyConversationsChanged();
        triggerHaptic("success");
        // Screen readers hear one announcement for the whole answer, never one per delta.
        if (answeredByStream) announceAnswerReady(translations.chat.answerReady);
      } catch (err) {
        if (epoch !== sessionEpochRef.current || controller.signal.aborted) return;
        const mapped = mapChatApiError(err);
        if (mapped.code === "aborted") return;
        if (mapped.code === "not_found") {
          conversationIdRef.current = null;
          setActiveConversationId(null);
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
          if (stopRequestedRef.current) {
            // Stop pressed (#259): keep what arrived, whatever step the request was in.
            stopRequestedRef.current = false;
            const partialText = streamText?.text ?? "";
            const stoppedConversationId = conversationIdRef.current;
            setMessages((prev) =>
              prev.map((m) =>
                m.id === assistantId &&
                (m.status === "pending" || m.status === "generating" || m.status === "streaming")
                  ? {
                      ...m,
                      status: "stopped",
                      content: partialText,
                      conversationId: stoppedConversationId ?? m.conversationId,
                      streamMessageId: startedMessageId ?? m.streamMessageId,
                    }
                  : m,
              ),
            );
            streamingStore.set("");
          }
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
      setActiveConversationId,
      notifyConversationsChanged,
      isOffline,
      queueQuestion,
    ],
  );

  /**
   * "Show full answer" on a stopped answer (#259): the server kept generating and stored it, so its status is polled
   * with the message id that the stream's "start" event gave.
   */
  const onShowFullAnswer = useCallback(
    (messageId: string) => {
      const target = messages.find((m) => m.id === messageId && m.status === "stopped");
      const serverMessageId = target?.streamMessageId;
      const convId = target?.conversationId ?? conversationIdRef.current;
      if (!target || !serverMessageId || !convId || isGeneratingRef.current) return;

      isGeneratingRef.current = true;
      setIsGenerating(true);
      setError(null);
      stopRequestedRef.current = false;
      const controller = new AbortController();
      activeRequestAbortRef.current = controller;
      const epoch = sessionEpochRef.current;
      const isCurrent = () => epoch === sessionEpochRef.current && !controller.signal.aborted;

      setMessages((prev) =>
        prev.map((m) => (m.id === messageId ? { ...m, status: "generating" } : m)),
      );

      void conversationService
        .pollMessageUntilDone({
          conversationId: convId,
          messageId: serverMessageId,
          signal: controller.signal,
        })
        .then((answer) => {
          if (!isCurrent()) return;
          const completed = mapConversationMessageToChatMessage(answer, target.spaceName);
          setMessages((prev) =>
            prev.map((m) =>
              m.id === messageId
                ? {
                    ...completed,
                    id: answer.id || messageId,
                    conversationId: completed.conversationId || convId,
                    clientKey: m.clientKey ?? messageId,
                    retryQuestion: m.retryQuestion,
                    status: "done",
                  }
                : m,
            ),
          );
          notifyConversationsChanged();
          triggerHaptic("success");
          announceAnswerReady(translations.chat.answerReady);
        })
        .catch((err) => {
          if (epoch !== sessionEpochRef.current || controller.signal.aborted) return;
          const mapped = mapChatApiError(err);
          if (mapped.code === "aborted") return;
          const message = formatChatErrorMessage(mapped, translations);
          setMessages((prev) =>
            prev.map((m) =>
              m.id === messageId ? { ...m, status: "failed", errorMessage: message } : m,
            ),
          );
          triggerHaptic("error");
        })
        .finally(() => {
          if (activeRequestAbortRef.current === controller) {
            activeRequestAbortRef.current = null;
          }
          if (epoch !== sessionEpochRef.current) return;
          if (stopRequestedRef.current) {
            // Stopped again while waiting: back to the stopped answer.
            stopRequestedRef.current = false;
            setMessages((prev) =>
              prev.map((m) =>
                m.id === messageId && m.status === "generating" ? { ...m, status: "stopped" } : m,
              ),
            );
          }
          isGeneratingRef.current = false;
          setIsGenerating(false);
        });
    },
    [messages, notifyConversationsChanged, translations],
  );

  /**
   * Stop button (#259): ends the request on this device only. The server keeps generating and stores the answer,
   * so what was received stays on screen with a "Stopped" note and a way to fetch the full answer.
   */
  const onStop = useCallback(() => {
    const controller = activeRequestAbortRef.current;
    if (!controller || !isGeneratingRef.current) return;
    stopRequestedRef.current = true;
    controller.abort();
  }, []);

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

  /**
   * Reads again whether the sources of the shown answers can be opened (#279): a document may have been
   * deleted, re-indexed or shared again since. A failure keeps what is shown; the API still guards the file.
   */
  const onRefreshSources = useCallback(async () => {
    const conversationId = conversationIdRef.current;
    if (!conversationId) return;
    const epoch = sessionEpochRef.current;
    try {
      const detail = await conversationService.getConversation(conversationId);
      if (epoch !== sessionEpochRef.current) return;
      setMessages((prev) => refreshCitationAvailability(prev, detail.messages ?? []));
    } catch {
      // Offline or signed out: nothing to update.
    }
  }, []);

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

  const allMessages = useMemo(
    () => (queued.messages.length > 0 ? [...messages, ...queued.messages] : messages),
    [messages, queued.messages],
  );

  return {
    messages: allMessages,
    onCancelQueued: queued.onCancelQueued,
    onRetryQueued: queued.onRetryQueued,
    input,
    setInput,
    isGenerating,
    isLoadingHistory,
    canSend,
    canSave,
    canReport,
    copiedMessageId,
    savingMessageIds,
    sharingMessageIds,
    onSend,
    onStop,
    onShowFullAnswer,
    onRetryMessage,
    onSearchAllSpaces,
    onCopyMessage,
    onToggleSaveMessage,
    onShareMessage,
    onReportMessage,
    onRefreshSources,
    onNewChat: startNewChat,
    streamingStore,
    error,
    onDismissError,
    spaceFilter,
  };
}

export const useAiChatViewModel = useOrviaChatViewModel;
