import { chatActionErrorText } from "@/utils/chat-error-text";
import { useI18n } from "@/i18n";
import type { ChatSummary } from "@/models/chat";
import {
  ChatServiceError,
  conversationService,
  mapChatApiError,
} from "@/services";
import {
  mapConversationToChatSummary,
  normalizeConversationTitle,
  sortChatsByRecency,
} from "@/utils/chat-helpers";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAppSession } from "./app-session-context";
import { useDrawer } from "./drawer-context";

function computeInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "OR";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

export function useDrawerViewModel() {
  const { user, isAuthenticated, isReady: isSessionReady, signOut } =
    useAppSession();
  const {
    activeConversationId,
    conversationsRevision,
    notifyConversationsChanged,
    triggerNewChat,
  } = useDrawer();
  const { translations } = useI18n();
  const [liveState, setLiveState] = useState<{
    fetchKey: string;
    userId: string;
    chats: ChatSummary[];
  } | null>(null);
  const [mutatingId, setMutatingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const mutatingRef = useRef(false);

  const currentUserId = user?.id ?? null;
  const liveFetchKey =
    isSessionReady && isAuthenticated && currentUserId
      ? `${currentUserId}:${conversationsRevision}`
      : null;

  useEffect(() => {
    if (!liveFetchKey || !currentUserId) return;
    let active = true;
    const controller = new AbortController();

    conversationService
      .listConversations({ page: 1, limit: 20 }, controller.signal)
      .then((res) => {
        if (!active) return;
        setLiveState({
          fetchKey: liveFetchKey,
          userId: currentUserId,
          chats: res.data.map((conv) => mapConversationToChatSummary(conv)),
        });
      })
      .catch(() => {});

    return () => {
      active = false;
      controller.abort();
    };
  }, [liveFetchKey, currentUserId]);

  const chats = useMemo(
    () =>
      liveFetchKey && liveState && liveState.userId === currentUserId
        ? liveState.chats
        : [],
    [liveFetchKey, liveState, currentUserId],
  );
  const isLoading = Boolean(
    liveFetchKey && liveState?.fetchKey !== liveFetchKey,
  );

  const renameChat = useCallback(
    async (chatId: string, newTitle: string): Promise<boolean> => {
      const cleanTitle = normalizeConversationTitle(newTitle);
      if (!cleanTitle) {
        setActionError(translations.chats.renameEmptyError);
        return false;
      }
      if (mutatingRef.current) return false;
      mutatingRef.current = true;
      setMutatingId(chatId);
      setActionError(null);

      try {
        const updated = await conversationService.renameConversation(
          chatId,
          cleanTitle,
        );
        const mapped = mapConversationToChatSummary(updated);
        setLiveState((prev) =>
          prev && prev.userId === currentUserId
            ? {
                ...prev,
                chats: sortChatsByRecency(
                  prev.chats.map((c) =>
                    c.id === chatId ? { ...c, ...mapped } : c,
                  ),
                ),
              }
            : prev,
        );
        notifyConversationsChanged();
        return true;
      } catch (err) {
        const mappedErr =
          err instanceof ChatServiceError ? err : mapChatApiError(err);
        setActionError(
          chatActionErrorText(mappedErr, translations.chat, translations.chats.renameActionError),
        );
        return false;
      } finally {
        mutatingRef.current = false;
        setMutatingId(null);
      }
    },
    [
      currentUserId,
      notifyConversationsChanged,
      translations.chats.renameEmptyError,
      translations.chats.renameActionError,
      translations.chat,
    ],
  );

  const deleteChat = useCallback(
    async (chatId: string): Promise<boolean> => {
      if (mutatingRef.current) return false;
      mutatingRef.current = true;
      setMutatingId(chatId);
      setActionError(null);

      try {
        await conversationService.deleteConversation(chatId);
        setLiveState((prev) =>
          prev && prev.userId === currentUserId
            ? {
                ...prev,
                chats: prev.chats.filter((c) => c.id !== chatId),
              }
            : prev,
        );
        if (activeConversationId === chatId) {
          triggerNewChat();
        }
        notifyConversationsChanged();
        return true;
      } catch (err) {
        const mappedErr =
          err instanceof ChatServiceError ? err : mapChatApiError(err);
        setActionError(
          chatActionErrorText(mappedErr, translations.chat, translations.chats.deleteActionError),
        );
        return false;
      } finally {
        mutatingRef.current = false;
        setMutatingId(null);
      }
    },
    [
      currentUserId,
      activeConversationId,
      triggerNewChat,
      notifyConversationsChanged,
      translations.chats.deleteActionError,
      translations.chat,
    ],
  );

  const dismissActionError = useCallback(() => {
    setActionError(null);
  }, []);

  const userDisplayName = user?.fullName ?? translations.profile.defaultFullName;
  const userInitials = user?.fullName
    ? computeInitials(user.fullName)
    : translations.profile.defaultInitials;

  return {
    chats,
    isLoading,
    activeChatId: activeConversationId,
    mutatingId,
    actionError,
    dismissActionError,
    userDisplayName,
    userInitials,
    renameChat,
    deleteChat,
    signOut,
  };
}
