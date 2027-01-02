import { chatActionErrorText } from "@/utils/chat-error-text";
import { useI18n } from "@/i18n";
import type { ChatSummary } from "@/models/chat";
import type { Space } from "@/models/space";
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

const PAGE_LIMIT = 20;

export type ChatsListStatus =
  | "loading"
  | "ready"
  | "error"
  | "unauthorized"
  | "forbidden";

interface ChatsLoadResult {
  requestKey: string;
  userId: string;
  status: Exclude<ChatsListStatus, "loading">;
  chats: ChatSummary[];
  page: number;
  totalPages: number;
  total: number;
}

export function useChatsViewModel() {
  const {
    user,
    isAuthenticated,
    isReady: isSessionReady,
    refreshSession,
  } = useAppSession();
  const {
    activeConversationId,
    conversationsRevision,
    notifyConversationsChanged,
    triggerNewChat,
  } = useDrawer();
  const { translations } = useI18n();

  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [selectedSpaceId, setSelectedSpaceId] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  const [spacesState, setSpacesState] = useState<{
    key: string;
    spaces: Space[];
  } | null>(null);
  const [result, setResult] = useState<ChatsLoadResult | null>(null);
  const [refreshingKey, setRefreshingKey] = useState<string | null>(null);
  const [loadingMoreKey, setLoadingMoreKey] = useState<string | null>(null);
  const [mutatingId, setMutatingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const mutatingRef = useRef(false);
  const loadMoreAbortRef = useRef<AbortController | null>(null);

  const currentUserId = user?.id ?? null;
  const filterKey = `${debouncedSearch}:${selectedSpaceId ?? ""}:${currentUserId ?? ""}`;
  const requestKey = `${filterKey}:${reloadNonce}:${conversationsRevision}`;
  const spacesFetchKey =
    isSessionReady && isAuthenticated && currentUserId ? currentUserId : null;
  const liveFetchKey =
    isSessionReady && isAuthenticated && currentUserId ? requestKey : null;

  useEffect(() => {
    const trimmed = search.trim();
    if (!trimmed) return;
    const timer = setTimeout(() => {
      setDebouncedSearch(trimmed);
    }, 250);
    return () => clearTimeout(timer);
  }, [search]);

  const handleSetSearch = useCallback((value: string) => {
    setSearch(value);
    if (!value.trim()) {
      setDebouncedSearch("");
    }
  }, []);

  useEffect(() => {
    return () => {
      loadMoreAbortRef.current?.abort();
      loadMoreAbortRef.current = null;
    };
  }, [liveFetchKey]);

  // Load authorized spaces so users can filter conversations by space (#123, #144).
  useEffect(() => {
    if (!spacesFetchKey) return;
    const controller = new AbortController();
    let active = true;
    conversationService
      .listAuthorizedSpaces({ limit: 100 }, controller.signal)
      .then((res) => {
        if (active) {
          setSpacesState({ key: spacesFetchKey, spaces: res.data });
        }
      })
      .catch(() => {});
    return () => {
      active = false;
      controller.abort();
    };
  }, [spacesFetchKey]);

  // Load conversation list from the Orvia API (#123, #144).
  useEffect(() => {
    if (!liveFetchKey || !currentUserId) return;
    let active = true;
    const controller = new AbortController();

    conversationService
      .listConversations(
        {
          page: 1,
          limit: PAGE_LIMIT,
          spaceId: selectedSpaceId ?? undefined,
          q: debouncedSearch || undefined,
        },
        controller.signal,
      )
      .then((res) => {
        if (!active) return;
        const mapped = res.data.map((conv) => mapConversationToChatSummary(conv));
        setResult({
          requestKey: liveFetchKey,
          userId: currentUserId,
          status: "ready",
          chats: mapped,
          page: res.page,
          totalPages: res.totalPages,
          total: res.total,
        });
      })
      .catch((err) => {
        if (!active) return;
        const mappedErr = mapChatApiError(err);
        if (mappedErr.code === "aborted") return;
        let nextStatus: Exclude<ChatsListStatus, "loading"> = "error";
        if (mappedErr.code === "unauthorized") nextStatus = "unauthorized";
        else if (mappedErr.code === "forbidden") nextStatus = "forbidden";

        setResult({
          requestKey: liveFetchKey,
          userId: currentUserId,
          status: nextStatus,
          chats: [],
          page: 1,
          totalPages: 1,
          total: 0,
        });
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [liveFetchKey, currentUserId, debouncedSearch, selectedSpaceId]);

  const spaces = useMemo(
    () => (spacesFetchKey && spacesState?.key === spacesFetchKey ? spacesState.spaces : []),
    [spacesFetchKey, spacesState],
  );

  const userResult =
    isAuthenticated && currentUserId && result?.userId === currentUserId
      ? result
      : null;

  const status: ChatsListStatus = !isSessionReady
    ? "loading"
    : !isAuthenticated || !currentUserId
      ? "unauthorized"
      : userResult === null
        ? "loading"
        : userResult.status;

  const chats = useMemo(() => userResult?.chats ?? [], [userResult]);
  const refreshing =
    refreshingKey === requestKey && userResult?.requestKey !== requestKey;
  const isFetching =
    Boolean(liveFetchKey) && userResult?.requestKey !== requestKey;
  const loadingMore = loadingMoreKey === requestKey;
  const hasMore =
    status === "ready" &&
    userResult !== null &&
    userResult.page < userResult.totalPages;

  const refresh = useCallback(() => {
    const nextKey = `${filterKey}:${reloadNonce + 1}:${conversationsRevision}`;
    setRefreshingKey(nextKey);
    if (!isAuthenticated) {
      void refreshSession().finally(() => {
        setReloadNonce((n) => n + 1);
      });
      return;
    }
    setReloadNonce((n) => n + 1);
  }, [
    filterKey,
    reloadNonce,
    conversationsRevision,
    isAuthenticated,
    refreshSession,
  ]);

  const retry = useCallback(() => {
    if (!isAuthenticated) {
      void refreshSession().finally(() => {
        setReloadNonce((n) => n + 1);
      });
      return;
    }
    setReloadNonce((n) => n + 1);
  }, [isAuthenticated, refreshSession]);

  const loadMore = useCallback(() => {
    if (!userResult || loadingMore || userResult.page >= userResult.totalPages) {
      return;
    }
    const targetKey = requestKey;
    const nextPage = userResult.page + 1;
    loadMoreAbortRef.current?.abort();
    const controller = new AbortController();
    loadMoreAbortRef.current = controller;
    setLoadingMoreKey(targetKey);

    conversationService
      .listConversations(
        {
          page: nextPage,
          limit: PAGE_LIMIT,
          spaceId: selectedSpaceId ?? undefined,
          q: debouncedSearch || undefined,
        },
        controller.signal,
      )
      .then((res) => {
        if (controller.signal.aborted) return;
        setResult((prev) => {
          if (!prev || prev.requestKey !== targetKey) return prev;
          const seen = new Set(prev.chats.map((c) => c.id));
          const merged = [...prev.chats];
          for (const conv of res.data) {
            if (!seen.has(conv.id)) {
              seen.add(conv.id);
              merged.push(mapConversationToChatSummary(conv));
            }
          }
          return {
            ...prev,
            chats: merged,
            page: res.page,
            totalPages: res.totalPages,
            total: res.total,
          };
        });
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        const mappedErr = mapChatApiError(err);
        if (mappedErr.code === "aborted") return;
        setActionError(chatActionErrorText(mappedErr, translations.chat, translations.chats.errorDescription));
      })
      .finally(() => {
        if (loadMoreAbortRef.current === controller) {
          loadMoreAbortRef.current = null;
        }
        setLoadingMoreKey((current) => (current === targetKey ? null : current));
      });
  }, [
    userResult,
    loadingMore,
    requestKey,
    selectedSpaceId,
    debouncedSearch,
    translations.chats.errorDescription,
    translations.chat,
  ]);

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
        const mappedSummary = mapConversationToChatSummary(updated);
        setResult((prev) => {
          if (!prev || prev.userId !== currentUserId) return prev;
          const nextChats = prev.chats.map((c) =>
            c.id === chatId ? { ...c, ...mappedSummary } : c,
          );
          return {
            ...prev,
            chats: debouncedSearch
              ? nextChats.filter((c) =>
                  c.title.toLowerCase().includes(debouncedSearch.toLowerCase()),
                )
              : sortChatsByRecency(nextChats),
          };
        });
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
      debouncedSearch,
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
        setResult((prev) => {
          if (!prev || prev.userId !== currentUserId) return prev;
          return {
            ...prev,
            chats: prev.chats.filter((c) => c.id !== chatId),
            total: Math.max(0, prev.total - 1),
          };
        });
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

  return {
    chats,
    search,
    setSearch: handleSetSearch,
    spaces,
    selectedSpaceId,
    setSelectedSpaceId,
    status,
    refreshing,
    isFetching,
    loadingMore,
    hasMore,
    mutatingId,
    actionError,
    dismissActionError,
    refresh,
    retry,
    loadMore,
    renameChat,
    deleteChat,
  };
}
