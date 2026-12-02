import { isFinalProcessingState, type DocumentItem } from "@/models/document";
import { ApiError, documentService } from "@/services";
import { PERMISSIONS } from "@/utils/permissions";
import { useFocusEffect } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { AppState } from "react-native";
import { useAppSession } from "./app-session-context";

const PAGE_SIZE = 20;
const MAX_LIMIT = 100;

/** Delay between two refreshes while documents are still being processed. */
export const POLL_INTERVAL_MS = 4_000;
/** Polling stops after this long (≈ 75 refreshes); a manual refresh starts it again. */
export const POLL_MAX_DURATION_MS = 5 * 60_000;
const MAX_POLLS = Math.round(POLL_MAX_DURATION_MS / POLL_INTERVAL_MS);

export type SpaceDocumentsErrorKind = "unauthenticated" | "forbidden" | "network" | "generic";

type FetchMode = "initial" | "refresh" | "more" | "silent" | "poll";

function classifyError(err: unknown): SpaceDocumentsErrorKind {
  if (err instanceof ApiError) {
    if (err.isNetworkError) return "network";
    if (err.status === 401) return "unauthenticated";
    if (err.status === 403) return "forbidden";
  }
  return "generic";
}

/** A document whose current version is still going through processing. */
function isProcessing(doc: DocumentItem): boolean {
  return doc.currentVersion != null && !isFinalProcessingState(doc.currentVersion.status);
}

/**
 * Lists the documents of one space (§3.1 step 2). Which documents come back is
 * decided by the API: document managers get every status (with the error
 * reason), other readers only `available` ones. Only managers are shown the
 * processing status, and only managers' lists are refreshed automatically.
 *
 * Polling: every `POLL_INTERVAL_MS` while a listed document is not `available`
 * or `error`. It stops when all are final, when the screen loses focus, when the
 * app goes to the background, on 401/403, or after `POLL_MAX_DURATION_MS`.
 */
export function useSpaceDocumentsViewModel(spaceId: string) {
  const { isReady, isAuthenticated, hasPermission, refreshSession } = useAppSession();
  const canSeeStatus = isAuthenticated && hasPermission(PERMISSIONS.DOCUMENTS_MANAGE);

  const [documents, setDocuments] = useState<DocumentItem[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(0);
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [error, setError] = useState<SpaceDocumentsErrorKind | null>(null);

  const [isFocused, setIsFocused] = useState(false);
  const [isAppActive, setIsAppActive] = useState(() => AppState.currentState !== "background");
  const [pollsDone, setPollsDone] = useState(0);
  const [pollingStopped, setPollingStopped] = useState(false);

  // Only the latest user-triggered request may update state; polls yield to it.
  const requestId = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const loadedCount = useRef(0);

  useEffect(() => {
    loadedCount.current = documents.length;
  }, [documents.length]);

  useEffect(() => {
    const sub = AppState.addEventListener("change", (s) => setIsAppActive(s !== "background"));
    return () => sub.remove();
  }, []);

  const fetchPage = useCallback(
    async (target: number, mode: FetchMode) => {
      const isPoll = mode === "poll";
      if (!isPoll) {
        requestId.current++;
        abortRef.current?.abort();
        // Any user-driven load restarts the polling budget.
        setPollsDone(0);
        setPollingStopped(false);
      }
      const id = requestId.current;
      const controller = new AbortController();
      if (!isPoll) abortRef.current = controller;

      if (mode === "initial") {
        setIsLoading(true);
        setDocuments([]);
        setTotal(0);
        setPage(0);
      }
      if (mode === "refresh") setIsRefreshing(true);
      if (mode === "more") setIsLoadingMore(true);
      if (mode !== "more" && !isPoll) setError(null);

      // A poll re-reads everything loaded so far (page 1, up to the API maximum).
      const limit = isPoll
        ? Math.min(MAX_LIMIT, Math.max(PAGE_SIZE, loadedCount.current))
        : PAGE_SIZE;

      try {
        const res = await documentService.listDocuments(
          { spaceId, page: isPoll ? 1 : target, limit },
          isPoll ? undefined : controller.signal,
        );
        if (id !== requestId.current) return;
        setDocuments((prev) => {
          if (mode === "more") {
            const seen = new Set(prev.map((d) => d.id));
            return [...prev, ...res.data.filter((d) => !seen.has(d.id))];
          }
          if (isPoll) {
            // Refresh what is loaded in place and add new documents on top.
            const fresh = new Set(res.data.map((d) => d.id));
            return [...res.data, ...prev.filter((d) => !fresh.has(d.id))];
          }
          return res.data;
        });
        setTotal(res.total);
        if (!isPoll) setPage(res.page);
        if (!isPoll) setError(null);
      } catch (err) {
        if (id !== requestId.current) return;
        if (err instanceof Error && err.name === "AbortError") return;
        const kind = classifyError(err);
        if (isPoll) {
          // A network blip is retried at the next tick; a lost session or
          // permission ends the polling.
          if (kind === "unauthenticated" || kind === "forbidden") setPollingStopped(true);
          return;
        }
        if (mode === "silent" && loadedCount.current > 0) return;
        // A failed load must not leave another user's/old rows on screen.
        if (mode !== "more") {
          setDocuments([]);
          setTotal(0);
          setPage(0);
        }
        setError(kind);
      } finally {
        if (!isPoll && id === requestId.current) {
          setIsLoading(false);
          setIsRefreshing(false);
          setIsLoadingMore(false);
        }
        // Counted even if superseded, so the next poll is always scheduled.
        if (isPoll) setPollsDone((n) => n + 1);
      }
    },
    [spaceId],
  );

  // Load when the screen gains focus (so a document just imported from the
  // spaces screen is there, `pending`), and stop everything when it loses it.
  useFocusEffect(
    useCallback(() => {
      setIsFocused(true);
      if (isReady && isAuthenticated) {
        void fetchPage(1, loadedCount.current > 0 ? "silent" : "initial");
      }
      return () => {
        setIsFocused(false);
        abortRef.current?.abort();
      };
    }, [isReady, isAuthenticated, fetchPage]),
  );

  const isProcessingAny = canSeeStatus && documents.some(isProcessing);
  const budgetLeft = pollsDone < MAX_POLLS;
  const isPolling = isFocused && isAppActive && isProcessingAny && !pollingStopped && budgetLeft;

  useEffect(() => {
    if (!isPolling) return;
    const timer = setTimeout(() => void fetchPage(1, "poll"), POLL_INTERVAL_MS);
    // `pollsDone` changes after every poll, which schedules the next one.
    return () => clearTimeout(timer);
  }, [isPolling, pollsDone, fetchPage]);

  const refresh = useCallback(async () => {
    if (!isAuthenticated) {
      await refreshSession();
      return;
    }
    await fetchPage(1, "refresh");
  }, [isAuthenticated, refreshSession, fetchPage]);

  const retry = useCallback(async () => {
    if (!isAuthenticated) {
      await refreshSession();
      return;
    }
    await fetchPage(1, "initial");
  }, [isAuthenticated, refreshSession, fetchPage]);

  const hasMore = documents.length < total && page > 0;

  const loadMore = useCallback(() => {
    if (!hasMore || isLoading || isRefreshing || isLoadingMore || error) return;
    void fetchPage(Math.floor(documents.length / PAGE_SIZE) + 1, "more");
  }, [hasMore, isLoading, isRefreshing, isLoadingMore, error, documents.length, fetchPage]);

  const signedOut = isReady && !isAuthenticated;

  return {
    documents: signedOut ? [] : documents,
    total,
    /** Managers only: whether to show each document's processing status. */
    canSeeStatus,
    isLoading: signedOut ? false : isLoading,
    isRefreshing,
    isLoadingMore,
    error: signedOut ? ("unauthenticated" as SpaceDocumentsErrorKind) : error,
    hasMore,
    /** The list is being refreshed automatically because documents are processing. */
    isAutoRefreshing: isPolling,
    /** Documents are still processing but automatic refresh stopped (time limit or session). */
    isAutoRefreshPaused: isProcessingAny && (pollingStopped || !budgetLeft),
    refresh,
    retry,
    loadMore,
  };
}
