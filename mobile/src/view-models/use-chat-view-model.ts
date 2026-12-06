import {
  createStreamingStore,
  type ChatContextValue,
  type ChatMessage,
  type ChatSpaceFilterState,
} from "@/components/chat";
import { useI18n, type AppTranslations } from "@/i18n";
import type { ConversationMessage } from "@/models/chat";
import type { Space } from "@/models/space";
import {
  ChatServiceError,
  conversationService,
  loadHapticFeedback,
  mapChatApiError,
  normalizeQuestionInput,
} from "@/services";
import {
  buildAllSpacesFilter,
  normalizeAssistantEvidence,
  normalizeConversationTitle,
} from "@/utils/chat-helpers";
import * as Haptics from "expo-haptics";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform } from "react-native";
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

export function useChatPermissionsViewModel() {
  const { isAuthenticated, canImportDocuments, canSendMessages } = useAppSession();
  return {
    // Preserve template "+" attachment trigger until #132 authentication is active.
    canAccessAttachments: !isAuthenticated || canImportDocuments,
    canSendMessages: !isAuthenticated || canSendMessages,
  };
}

export function useOrviaChatViewModel(options: { initialSpaceId?: string } = {}): ChatContextValue {
  const {
    user,
    isAuthenticated,
    isReady: isSessionReady,
    canSendMessages,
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
    setSelectionOverride(null);
    isGeneratingRef.current = false;
    setIsGenerating(false);
    setMessages([]);
    setError(null);
    streamingStore.set("");
  }, [streamingStore]);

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
    onSend,
    onRetryMessage,
    onSearchAllSpaces,
    onNewChat: startNewChat,
    streamingStore,
    error,
    onDismissError,
    spaceFilter,
  };
}

export const useAiChatViewModel = useOrviaChatViewModel;
