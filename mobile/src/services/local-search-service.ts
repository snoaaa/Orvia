import type { SearchQuery } from "@/models/search";
import {
  NO_LOCAL_RESULTS,
  filterSearchableRows,
  searchOfflineRows,
  type LocalSearchResults,
} from "@/utils/local-search";
import { getOfflineOwner, localStorage } from "./storage";

/**
 * Search on the device (#288): reads what the offline cache holds for the signed-in user and matches it with no
 * network call. Access is as of the last online sync: the rows are the ones stored then, minus what the
 * access filter removes (other users, unavailable references, spaces no longer kept or readable).
 */
export const localSearchService = {
  /** True when a user is signed in, so there is an offline cache to read. */
  canSearch(): boolean {
    return getOfflineOwner() !== null;
  },

  async search(query: SearchQuery): Promise<LocalSearchResults> {
    const userId = getOfflineOwner();
    if (!userId) return NO_LOCAL_RESULTS;
    const rows = await localStorage.getOfflineSearchRows(userId);
    return searchOfflineRows(filterSearchableRows(rows, userId), query.q, { spaceId: query.spaceId });
  },
};
