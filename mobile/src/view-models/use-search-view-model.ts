import type {
  SearchErrorKind,
  SearchFilters,
  SearchQuery,
  SearchResult,
} from "@/models/search";
import type { Space } from "@/models/space";
import { searchService, spaceService } from "@/services";
import {
  NO_SEARCH_FILTERS,
  SEARCH_MIN_LENGTH,
  classifySearchError,
  countSearchFilters,
  mergeSearchResults,
} from "@/utils/search-helpers";
import { useCallback, useEffect, useRef, useState } from "react";
import { useAppSession } from "./app-session-context";

const SPACES_LIMIT = 100;

interface SearchState {
  /** Results are only ever shown to the user who searched. */
  userId: string | null;
  query: SearchQuery;
  results: SearchResult[];
  total: number;
  page: number;
  totalPages: number;
  loading: "search" | "more" | null;
  error: SearchErrorKind | null;
  moreFailed: boolean;
}

/** Corpus search outside the chat (#283). The API decides what each user may find. */
export function useSearchViewModel() {
  const { isReady, isAuthenticated, user, canReadDocuments, refreshSession } = useAppSession();
  const userId = user?.id ?? null;

  const [text, setText] = useState("");
  const [filters, setFilters] = useState<SearchFilters>(NO_SEARCH_FILTERS);
  const [state, setState] = useState<SearchState | null>(null);
  const [spaces, setSpaces] = useState<Space[]>([]);

  // Only the latest request may update the state.
  const abortRef = useRef<AbortController | null>(null);
  useEffect(() => () => abortRef.current?.abort(), []);

  // The spaces only feed the filter: the search works without them.
  useEffect(() => {
    if (!isReady || !isAuthenticated || !canReadDocuments) return;
    const controller = new AbortController();
    spaceService
      .listSpaces({ limit: SPACES_LIMIT }, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) setSpaces(res.data);
      })
      .catch(() => {
        if (!controller.signal.aborted) setSpaces([]);
      });
    return () => controller.abort();
  }, [isReady, isAuthenticated, canReadDocuments, userId]);

  const run = useCallback(
    async (query: SearchQuery) => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const base: SearchState = {
        userId,
        query,
        results: [],
        total: 0,
        page: 0,
        totalPages: 0,
        loading: null,
        error: null,
        moreFailed: false,
      };
      setState({ ...base, loading: "search" });
      try {
        const res = await searchService.search(query, 1, controller.signal);
        if (controller.signal.aborted) return;
        setState({
          ...base,
          results: res.data,
          total: res.total,
          page: res.page,
          totalPages: res.totalPages,
        });
      } catch (err) {
        if (controller.signal.aborted) return;
        setState({ ...base, error: classifySearchError(err) });
      }
    },
    [userId],
  );

  const current = state && state.userId === userId ? state : null;
  const trimmed = text.trim();
  const canSubmit = trimmed.length >= SEARCH_MIN_LENGTH;

  const submit = () => {
    if (canSubmit) void run({ q: trimmed, ...filters });
  };

  /** A filter applies at once to a search already made. */
  const applyFilters = (next: SearchFilters) => {
    setFilters(next);
    if (current) void run({ ...next, q: current.query.q });
  };

  const clearText = () => {
    abortRef.current?.abort();
    setText("");
    setState(null);
  };

  const retry = async () => {
    if (!isAuthenticated) {
      await refreshSession();
      return;
    }
    if (current) await run(current.query);
  };

  const loadMore = async () => {
    if (!current || current.loading || current.page >= current.totalPages) return;
    const controller = new AbortController();
    abortRef.current = controller;
    setState({ ...current, loading: "more", moreFailed: false });
    try {
      const res = await searchService.search(current.query, current.page + 1, controller.signal);
      if (controller.signal.aborted) return;
      setState({
        ...current,
        results: mergeSearchResults(current.results, res.data),
        total: res.total,
        page: res.page,
        totalPages: res.totalPages,
        moreFailed: false,
      });
    } catch (err) {
      if (controller.signal.aborted) return;
      const error = classifySearchError(err);
      // Keep the results already shown, unless the session ended.
      if (error === "unauthenticated") setState({ ...current, results: [], error });
      else setState({ ...current, moreFailed: true });
    }
  };

  let error: SearchErrorKind | null = current?.error ?? null;
  if (isReady && !isAuthenticated) error = "unauthenticated";
  else if (isReady && !canReadDocuments) error = "forbidden";

  return {
    text,
    setText,
    clearText,
    canSubmit,
    submit,
    filters,
    filterCount: countSearchFilters(filters),
    applyFilters,
    clearFilters: () => applyFilters(NO_SEARCH_FILTERS),
    spaces,
    /** The words the results belong to; null before the first search. */
    searchedText: current?.query.q ?? null,
    results: error ? [] : (current?.results ?? []),
    total: current?.total ?? 0,
    isSessionReady: isReady,
    isSearching: current?.loading === "search",
    isLoadingMore: current?.loading === "more",
    hasMore: current !== null && current.page < current.totalPages,
    loadMoreFailed: current?.moreFailed ?? false,
    error,
    retry,
    loadMore,
  };
}
