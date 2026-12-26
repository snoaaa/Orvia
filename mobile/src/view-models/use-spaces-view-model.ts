import type { Space } from "@/models/space";
import { ApiError, spaceService } from "@/services";
import { useCallback, useEffect, useRef, useState } from "react";
import { useAppSession } from "./app-session-context";

const PAGE_SIZE = 20;
const SEARCH_DEBOUNCE_MS = 350;

export type SpacesErrorKind = "unauthenticated" | "forbidden" | "network" | "generic";

function classifyError(err: unknown): SpacesErrorKind {
  if (err instanceof ApiError) {
    if (err.isNetworkError) return "network";
    if (err.status === 401) return "unauthenticated";
    if (err.status === 403) return "forbidden";
  }
  return "generic";
}

/**
 * Lists the spaces the signed-in user may see (§4.7). Visibility is decided by
 * the API (`GET /documents/spaces`); this hook only fetches, pages and searches.
 */
export function useSpacesViewModel() {
  const { isReady, isAuthenticated, user, refreshSession } = useAppSession();
  const userId = user?.id ?? null;

  const [spaces, setSpaces] = useState<Space[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(0);
  const [totalPages, setTotalPages] = useState(0);
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [error, setError] = useState<SpacesErrorKind | null>(null);

  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");

  // Only the latest request may update state (guards against stale responses).
  const requestId = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const t = setTimeout(() => setSearch(searchInput.trim()), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [searchInput]);

  const fetchPage = useCallback(
    async (target: number, mode: "initial" | "refresh" | "more") => {
      const id = ++requestId.current;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;

      if (mode === "initial") {
        setIsLoading(true);
        setSpaces([]);
        setTotal(0);
        setPage(0);
        setTotalPages(0);
      }
      if (mode === "refresh") setIsRefreshing(true);
      if (mode === "more") setIsLoadingMore(true);
      if (mode !== "more") setError(null);

      try {
        const res = await spaceService.listSpaces(
          { page: target, limit: PAGE_SIZE, search },
          controller.signal,
        );
        if (id !== requestId.current) return;
        setSpaces((prev) => {
          if (target === 1) return res.data;
          const seen = new Set(prev.map((s) => s.id));
          return [...prev, ...res.data.filter((s) => !seen.has(s.id))];
        });
        setTotal(res.total);
        setPage(res.page);
        setTotalPages(res.totalPages);
        setError(null);
      } catch (err) {
        if (id !== requestId.current) return;
        if (err instanceof Error && err.name === "AbortError") return;
        // A failed refresh or search must not leave another user's/old rows on screen.
        if (mode !== "more") {
          setSpaces([]);
          setTotal(0);
          setPage(0);
          setTotalPages(0);
        }
        setError(classifyError(err));
      } finally {
        if (id === requestId.current) {
          setIsLoading(false);
          setIsRefreshing(false);
          setIsLoadingMore(false);
        }
      }
    },
    [search],
  );

  // First load, new search text, or a different signed-in user: start from page 1.
  useEffect(() => {
    if (!isReady) return;
    if (!isAuthenticated) {
      requestId.current++;
      abortRef.current?.abort();
      return;
    }
    // Fetch-on-change: fetchPage resets the list and starts the request for the new query/user.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void fetchPage(1, "initial");
    return () => abortRef.current?.abort();
  }, [isReady, isAuthenticated, userId, fetchPage]);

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

  const hasMore = page > 0 && page < totalPages;

  const loadMore = useCallback(() => {
    if (!hasMore || isLoading || isRefreshing || isLoadingMore || error) return;
    void fetchPage(page + 1, "more");
  }, [hasMore, isLoading, isRefreshing, isLoadingMore, error, page, fetchPage]);

  // Signed out (or session lost): never show rows from a previous user.
  const signedOut = isReady && !isAuthenticated;

  return {
    spaces: signedOut ? [] : spaces,
    total,
    isLoading: signedOut ? false : isLoading,
    isRefreshing,
    isLoadingMore,
    error: signedOut ? ("unauthenticated" as SpacesErrorKind) : error,
    hasMore,
    searchInput,
    setSearchInput,
    isSearching: search.length > 0,
    refresh,
    retry,
    loadMore,
  };
}
