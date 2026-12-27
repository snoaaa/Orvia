import type { PaginatedSearchResults, SearchQuery } from "@/models/search";
import { buildSearchPath } from "@/utils/search-helpers";
import { apiClient } from "./api";

export const searchService = {
  /**
   * Searches the documents the signed-in user may read (#281). The API applies the
   * access rules; errors are the raw `ApiError`s, mapped by the caller.
   */
  search(query: SearchQuery, page: number, signal?: AbortSignal): Promise<PaginatedSearchResults> {
    return apiClient.get<PaginatedSearchResults>(buildSearchPath(query, page), { signal });
  },
};
