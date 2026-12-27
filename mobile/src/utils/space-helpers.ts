import type { ListSpacesQuery, Space } from "../models/space.ts";

export const SPACES_MAX_LIMIT = 100;
export const SPACES_MAX_SEARCH_LENGTH = 100;

export type SpacesErrorKind = "unauthenticated" | "forbidden" | "network" | "generic";

interface ApiErrorLike {
  name: string;
  status: number;
  isNetworkError?: boolean;
}

function isApiErrorLike(err: unknown): err is ApiErrorLike {
  return (
    err instanceof Error &&
    err.name === "ApiError" &&
    "status" in err &&
    typeof (err as { status: unknown }).status === "number"
  );
}

/** Builds the `GET /documents/spaces` path: clamps `limit` to 100 and trims `search`. */
export function buildListSpacesPath(query: ListSpacesQuery = {}): string {
  const params = new URLSearchParams();
  if (query.page !== undefined && Number.isFinite(query.page) && query.page >= 1) {
    params.set("page", String(Math.floor(query.page)));
  }
  if (query.limit !== undefined && Number.isFinite(query.limit) && query.limit >= 1) {
    params.set("limit", String(Math.min(SPACES_MAX_LIMIT, Math.max(1, Math.floor(query.limit)))));
  }
  const trimmedSearch = query.search?.trim().slice(0, SPACES_MAX_SEARCH_LENGTH);
  if (trimmedSearch) params.set("search", trimmedSearch);
  if (query.schoolId?.trim()) params.set("schoolId", query.schoolId.trim());

  const qs = params.toString();
  return qs ? `/documents/spaces?${qs}` : "/documents/spaces";
}

/** Maps an API or network failure on `GET /documents/spaces` into a UI error state. */
export function classifySpacesError(err: unknown): SpacesErrorKind {
  if (isApiErrorLike(err)) {
    if (err.isNetworkError || err.status === 0) return "network";
    if (err.status === 401) return "unauthenticated";
    if (err.status === 403) return "forbidden";
  }
  return "generic";
}

/** Replaces page 1 or appends subsequent pages without duplicating spaces by id. */
export function mergeSpacesPage(
  prev: readonly Space[],
  next: readonly Space[],
  page: number,
): Space[] {
  if (page <= 1) return [...next];
  const seen = new Set(prev.map((s) => s.id));
  return [...prev, ...next.filter((s) => !seen.has(s.id))];
}
