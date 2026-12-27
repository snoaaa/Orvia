import type { ListSpacesQuery, PaginatedSpaces } from "@/models/space";
import { buildListSpacesPath } from "@/utils/space-helpers";
import { apiClient } from "./api";

export { buildListSpacesPath };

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
