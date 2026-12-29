import type {
  DocumentItem,
  DocumentListStatus,
  DocumentTypeFilter,
} from "@/models/document";
import { DocumentViewerError, documentService } from "@/services";
import {
  hasProcessingDocuments,
  isAutoRefreshPaused,
  markQueuedAgain,
  mergePolledDocuments,
  POLL_INTERVAL_MS,
  shouldPoll,
} from "@/utils/document-status";
import { classifyImportError } from "@/utils/import-errors";
import { PERMISSIONS } from "@/utils/permissions";
import { useFocusEffect } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { AppState } from "react-native";
import { useAppSession } from "./app-session-context";

const PAGE_LIMIT = 20;
const MAX_POLL_LIMIT = 100;

/** A retry of a failed document (#275): being sent, or why it could not be. */
export type ProcessingRetryState = "sending" | "network" | "forbidden" | "failed";

interface DocumentsLoadResult {
  filterKey: string;
  requestKey: string;
  status: Exclude<DocumentListStatus, "loading">;
  documents: DocumentItem[];
  page: number;
  totalPages: number;
  total: number;
}

export function useDocumentsViewModel(options: { spaceId?: string } = {}) {
  const {
    isAuthenticated,
    isReady: isSessionReady,
    canReadDocuments,
    hasPermission,
    refreshSession,
  } = useAppSession();
  // Processing statuses are for document managers only; the API sends readers
  // only `available` versions, so there is nothing to show (or refresh) for them.
  const canSeeStatus = isAuthenticated && hasPermission(PERMISSIONS.DOCUMENTS_MANAGE);

  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [typeFilter, setTypeFilter] = useState<DocumentTypeFilter>("all");
  const [reloadNonce, setReloadNonce] = useState(0);

  const [result, setResult] = useState<DocumentsLoadResult | null>(null);
  const [refreshingKey, setRefreshingKey] = useState<string | null>(null);
  const [loadingMoreKey, setLoadingMoreKey] = useState<string | null>(null);

  // Automatic refresh (#138). Counters are tied to the request they belong to, so a
  // new filter, a manual refresh or a retry (new `requestKey`) restarts the 5-minute budget.
  const [isFocused, setIsFocused] = useState(false);
  const [isAppActive, setIsAppActive] = useState(() => AppState.currentState !== "background");
  const [pollState, setPollState] = useState<{
    key: string;
    done: number;
    stopped: boolean;
  } | null>(null);
  const loadedCountRef = useRef(0);

  const [retryStates, setRetryStates] = useState<Record<string, ProcessingRetryState>>({});
  // Drops an automatic refresh sent before the retry: its answer would show the old error again.
  const [retryNonce, setRetryNonce] = useState(0);
  const retryingIdsRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const blockedByPermissions = isAuthenticated && !canReadDocuments;
  const cleanSpaceId = options.spaceId?.trim() || undefined;
  const filterKey = `${debouncedSearch}:${typeFilter}:${cleanSpaceId ?? ""}`;
  const requestKey = `${filterKey}:${reloadNonce}`;

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(search.trim());
    }, 250);
    return () => clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    if (!isSessionReady || blockedByPermissions) {
      return;
    }

    let active = true;

    documentService
      .listDocuments({
        page: 1,
        limit: PAGE_LIMIT,
        q: debouncedSearch || undefined,
        type: typeFilter === "all" ? undefined : typeFilter,
        spaceId: cleanSpaceId,
      })
      .then((res) => {
        if (!active) return;
        setResult({
          filterKey,
          requestKey,
          status: "ready",
          documents: res.data,
          page: res.page,
          totalPages: res.totalPages,
          total: res.total,
        });
      })
      .catch((err) => {
        if (!active) return;
        let nextStatus: Exclude<DocumentListStatus, "loading"> = "error";
        if (err instanceof DocumentViewerError) {
          if (err.code === "unauthorized" || err.code === "forbidden") {
            nextStatus = err.code;
          }
        }
        setResult({
          filterKey,
          requestKey,
          status: nextStatus,
          documents: [],
          page: 1,
          totalPages: 1,
          total: 0,
        });
      });

    return () => {
      active = false;
    };
  }, [
    isSessionReady,
    blockedByPermissions,
    debouncedSearch,
    typeFilter,
    cleanSpaceId,
    filterKey,
    requestKey,
  ]);

  const hasCurrentFilterResult = result?.filterKey === filterKey;
  const activeResult = hasCurrentFilterResult ? result : null;
  const refreshing =
    refreshingKey !== null &&
    refreshingKey === requestKey &&
    result?.requestKey !== requestKey;
  const loadingMore = loadingMoreKey === requestKey;

  const status: DocumentListStatus = !isSessionReady
    ? "loading"
    : blockedByPermissions
      ? "forbidden"
      : activeResult
        ? activeResult.status
        : "loading";

  const documents = activeResult?.documents ?? [];
  const page = activeResult?.page ?? 1;
  const totalPages = activeResult?.totalPages ?? 1;
  const total = activeResult?.total ?? 0;

  const hasProcessing = canSeeStatus && status === "ready" && hasProcessingDocuments(documents);
  const pollsDone = pollState?.key === requestKey ? pollState.done : 0;
  const pollStopped = pollState?.key === requestKey && pollState.stopped;
  const polling = shouldPoll({
    canSeeStatus,
    isFocused,
    isAppActive,
    hasProcessing,
    stopped: pollStopped,
    pollsDone,
  });

  useEffect(() => {
    loadedCountRef.current = documents.length;
  }, [documents.length]);

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (next) =>
      setIsAppActive(next !== "background"),
    );
    return () => subscription.remove();
  }, []);

  // Polling only runs while the documents screen is focused.
  useFocusEffect(
    useCallback(() => {
      setIsFocused(true);
      return () => setIsFocused(false);
    }, []),
  );

  useEffect(() => {
    if (!polling) return;
    let active = true;
    const snapshotRequestKey = requestKey;
    const controller = new AbortController();

    const timer = setTimeout(() => {
      // Re-read everything loaded so far from page 1 (the API allows up to 100 per page).
      const limit = Math.min(MAX_POLL_LIMIT, Math.max(PAGE_LIMIT, loadedCountRef.current));
      let stop = false;
      documentService
        .listDocuments(
          {
            page: 1,
            limit,
            q: debouncedSearch || undefined,
            type: typeFilter === "all" ? undefined : typeFilter,
            spaceId: cleanSpaceId,
          },
          { signal: controller.signal },
        )
        .then((res) => {
          if (!active) return;
          setResult((prev) => {
            if (!prev || prev.requestKey !== snapshotRequestKey) return prev;
            const documents = mergePolledDocuments(prev.documents, res.data, limit);
            return {
              ...prev,
              status: "ready",
              documents,
              page: Math.max(
                1,
                Math.min(prev.page, Math.ceil(documents.length / PAGE_LIMIT) || 1),
              ),
              total: res.total,
              totalPages: Math.ceil(res.total / PAGE_LIMIT) || 1,
            };
          });
        })
        .catch((err) => {
          if (!active) return;
          // A network blip is retried at the next tick; a lost session or permission ends polling.
          if (
            err instanceof DocumentViewerError &&
            (err.code === "unauthorized" || err.code === "forbidden")
          ) {
            stop = true;
          }
        })
        .finally(() => {
          if (!active) return;
          setPollState((prev) => {
            const same = prev?.key === snapshotRequestKey ? prev : null;
            return {
              key: snapshotRequestKey,
              done: (same?.done ?? 0) + 1,
              stopped: (same?.stopped ?? false) || stop,
            };
          });
        });
    }, POLL_INTERVAL_MS);

    return () => {
      active = false;
      clearTimeout(timer);
      controller.abort();
    };
  }, [polling, pollsDone, requestKey, retryNonce, debouncedSearch, typeFilter, cleanSpaceId]);

  const refresh = useCallback(() => {
    const nextNonce = reloadNonce + 1;
    setRefreshingKey(`${filterKey}:${nextNonce}`);
    setReloadNonce(nextNonce);
  }, [filterKey, reloadNonce]);

  const retryProcessing = useCallback(
    async (documentId: string) => {
      if (retryingIdsRef.current.has(documentId)) return;
      retryingIdsRef.current.add(documentId);
      const setState = (state: ProcessingRetryState | null) => {
        if (!mountedRef.current) return;
        setRetryStates(({ [documentId]: _previous, ...others }) =>
          state ? { ...others, [documentId]: state } : others,
        );
      };
      setState("sending");
      try {
        await documentService.retryProcessing(documentId);
        if (!mountedRef.current) return;
        setResult((prev) => prev && { ...prev, documents: markQueuedAgain(prev.documents, documentId) });
        setPollState(null);
        setRetryNonce((n) => n + 1);
        setState(null);
      } catch (err) {
        if (!mountedRef.current) return;
        const { kind } = classifyImportError(err);
        if (kind === "duplicate" || kind === "notFound") {
          // Retried or deleted by someone else meanwhile: the list is out of date.
          setState(null);
          refresh();
          return;
        }
        setState(kind === "network" || kind === "forbidden" ? kind : "failed");
      } finally {
        retryingIdsRef.current.delete(documentId);
      }
    },
    [refresh],
  );

  const retry = useCallback(() => {
    setResult(null);
    void refreshSession().finally(() => {
      setReloadNonce((n) => n + 1);
    });
  }, [refreshSession]);

  const loadMore = useCallback(() => {
    if (loadingMore || refreshing || page >= totalPages || status !== "ready") {
      return;
    }
    const nextPage = page + 1;
    const snapshotRequestKey = requestKey;
    const snapshotFilterKey = filterKey;
    setLoadingMoreKey(snapshotRequestKey);

    documentService
      .listDocuments({
        page: nextPage,
        limit: PAGE_LIMIT,
        q: debouncedSearch || undefined,
        type: typeFilter === "all" ? undefined : typeFilter,
        spaceId: cleanSpaceId,
      })
      .then((res) => {
        setResult((prev) => {
          if (!prev || prev.requestKey !== snapshotRequestKey) {
            return prev;
          }
          const seen = new Set(prev.documents.map((d) => d.id));
          const merged = [...prev.documents];
          for (const item of res.data) {
            if (!seen.has(item.id)) {
              merged.push(item);
            }
          }
          return {
            filterKey: snapshotFilterKey,
            requestKey: snapshotRequestKey,
            status: "ready",
            documents: merged,
            page: res.page,
            totalPages: res.totalPages,
            total: res.total,
          };
        });
      })
      .catch(() => {
        // Keep currently loaded items intact if a pagination append fails.
      })
      .finally(() => {
        setLoadingMoreKey((curr) => (curr === snapshotRequestKey ? null : curr));
      });
  }, [
    loadingMore,
    refreshing,
    page,
    totalPages,
    status,
    requestKey,
    filterKey,
    debouncedSearch,
    typeFilter,
    cleanSpaceId,
  ]);

  return {
    status,
    canSeeStatus,
    /** Documents are being refreshed automatically because some are still processing. */
    isAutoRefreshing: polling,
    /** Documents are still processing but automatic refresh stopped (time limit or session). */
    isAutoRefreshPaused: isAutoRefreshPaused({
      canSeeStatus,
      hasProcessing,
      stopped: pollStopped,
      pollsDone,
    }),
    documents,
    total,
    hasMore: page < totalPages,
    search,
    setSearch,
    typeFilter,
    setTypeFilter,
    refreshing,
    loadingMore,
    refresh,
    loadMore,
    retry,
    /** Processes a failed document again (#275); its progress or problem is in `retryStates`, by document id. */
    retryProcessing,
    retryStates,
  };
}
