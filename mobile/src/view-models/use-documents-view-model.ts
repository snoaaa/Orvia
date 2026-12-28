import type {
  DocumentItem,
  DocumentListStatus,
  DocumentTypeFilter,
} from "@/models/document";
import { DocumentViewerError, documentService } from "@/services";
import { PERMISSIONS } from "@/utils/permissions";
import { useCallback, useEffect, useState } from "react";
import { useAppSession } from "./app-session-context";

const PAGE_LIMIT = 20;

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

  const refresh = useCallback(() => {
    const nextNonce = reloadNonce + 1;
    setRefreshingKey(`${filterKey}:${nextNonce}`);
    setReloadNonce(nextNonce);
  }, [filterKey, reloadNonce]);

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
  };
}
