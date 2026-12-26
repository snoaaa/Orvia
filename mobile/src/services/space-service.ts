import type { ListSpacesQuery, PaginatedSpaces } from "@/models/space";
import { apiClient } from "./api";

/** Builds the `GET /documents/spaces` path: clamps `limit` to 100 and trims `search`. */
export function buildListSpacesPath(query: ListSpacesQuery = {}): string {
  const params = new URLSearchParams();
  if (query.page && query.page >= 1) params.set("page", String(query.page));
  if (query.limit && query.limit >= 1) params.set("limit", String(Math.min(100, query.limit)));
  const trimmedSearch = query.search?.trim().slice(0, 100);
  if (trimmedSearch) params.set("search", trimmedSearch);
  if (query.schoolId?.trim()) params.set("schoolId", query.schoolId.trim());

  const qs = params.toString();
  return qs ? `/documents/spaces?${qs}` : "/documents/spaces";
}

export const spaceService = {
  /**
   * Lists the spaces the signed-in user may see. The visibility rule is applied
   * by the API (§4.7, #99); the app never filters spaces itself. Errors are the
   * raw `ApiError`s from the API client: callers map them as they need.
   */
  listSpaces(query: ListSpacesQuery = {}, signal?: AbortSignal): Promise<PaginatedSpaces> {
    return apiClient.get<PaginatedSpaces>(buildListSpacesPath(query), { signal });
  },
};
