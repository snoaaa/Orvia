import type {
  SearchErrorKind,
  SearchFilters,
  SearchQuery,
  SearchResult,
} from "@/models/search";
import type { Space } from "@/models/space";
import { conversationService, localSearchService, searchService } from "@/services";
import type { LocalConversationHit, LocalDocumentHit, LocalSearchResults } from "@/utils/local-search";
import {
  NO_SEARCH_FILTERS,
  SEARCH_MIN_LENGTH,
  classifySearchError,
  countSearchFilters,
  mergeSearchResults,
} from "@/utils/search-helpers";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAppSession } from "./app-session-context";

const SPACES_LIMIT = 100;

/** Where the results come from: the API, or the offline cache of this device (#288). */
export type SearchSource = "server" | "device";

/** Why the device was searched: the user chose it, or the API could not be reached. */
export type DeviceSearchReason = "chosen" | "offline";

export type DeviceSearchItem =
  | { kind: "conversation"; hit: LocalConversationHit }
  | { kind: "document"; hit: LocalDocumentHit };

interface SearchState {
  /** Results are only ever shown to the user who searched. */
  userId: string | null;
  query: SearchQuery;
  source: SearchSource;
  deviceReason: DeviceSearchReason | null;
  device: LocalSearchResults | null;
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
  // "Search on this device": skips the API and reads the offline cache (#288).
  const [onDevice, setOnDeviceState] = useState(false);

  // Only the latest request may update the state.
  const abortRef = useRef<AbortController | null>(null);
  useEffect(() => () => abortRef.current?.abort(), []);

  // The spaces only feed the filter: the search works without them.
  useEffect(() => {
    if (!isReady || !isAuthenticated || !canReadDocuments) return;
    const controller = new AbortController();
    // Falls back to the cached spaces when offline, so the space filter still works on the device.
    conversationService
      .listAuthorizedSpaces({ limit: SPACES_LIMIT }, controller.signal)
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
        source: "server",
        deviceReason: null,
        device: null,
        results: [],
        total: 0,
        page: 0,
        totalPages: 0,
        loading: null,
        error: null,
        moreFailed: false,
      };
      setState({ ...base, loading: "search" });

      const searchDevice = async (reason: DeviceSearchReason) => {
        try {
          const device = await localSearchService.search(query);
          if (controller.signal.aborted) return;
          setState({ ...base, source: "device", deviceReason: reason, device });
        } catch {
          if (controller.signal.aborted) return;
          setState({ ...base, error: "generic" });
        }
      };

      if (onDevice) {
        await searchDevice("chosen");
        return;
      }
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
        const error = classifySearchError(err);
        // No connection: the same words are searched in what this device holds (#288).
        if (error === "offline" && localSearchService.canSearch()) {
          await searchDevice("offline");
          return;
        }
        setState({ ...base, error });
      }
    },
    [userId, onDevice],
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

  /** Switches between the API and this device; a search already made is run again at once. */
  const setOnDevice = (next: boolean) => {
    setOnDeviceState(next);
    if (!current) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const query = current.query;
    const base: SearchState = { ...current, results: [], total: 0, page: 0, totalPages: 0, error: null, moreFailed: false };
    setState({ ...base, loading: "search" });
    if (next) {
      localSearchService
        .search(query)
        .then((device) => {
          if (!controller.signal.aborted) setState({ ...base, source: "device", deviceReason: "chosen", device });
        })
        .catch(() => {
          if (!controller.signal.aborted) setState({ ...base, error: "generic" });
        });
    } else {
      searchService
        .search(query, 1, controller.signal)
        .then((res) => {
          if (controller.signal.aborted) return;
          setState({
            ...base,
            source: "server",
            deviceReason: null,
            device: null,
            results: res.data,
            total: res.total,
            page: res.page,
            totalPages: res.totalPages,
          });
        })
        .catch((err) => {
          if (controller.signal.aborted) return;
          const error = classifySearchError(err);
          if (error === "offline" && localSearchService.canSearch()) {
            localSearchService
              .search(query)
              .then((device) => {
                if (!controller.signal.aborted) {
                  setState({ ...base, source: "device", deviceReason: "offline", device });
                }
              })
              .catch(() => {
                if (!controller.signal.aborted) setState({ ...base, error: "generic" });
              });
            return;
          }
          setState({ ...base, error });
        });
    }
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

  const deviceItems = useMemo<DeviceSearchItem[]>(() => {
    if (current?.source !== "device" || !current.device) return [];
    return [
      ...current.device.conversations.map((hit): DeviceSearchItem => ({ kind: "conversation", hit })),
      ...current.device.documents.map((hit): DeviceSearchItem => ({ kind: "document", hit })),
    ];
  }, [current]);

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
    total: current?.source === "device" ? deviceItems.length : (current?.total ?? 0),
    /** Where the shown results come from (#288). */
    source: current?.source ?? "server",
    deviceReason: current?.deviceReason ?? null,
    deviceItems: error ? [] : deviceItems,
    onDevice,
    setOnDevice,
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
