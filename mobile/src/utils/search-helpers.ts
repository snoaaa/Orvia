import type {
  SearchErrorKind,
  SearchFilters,
  SearchPassage,
  SearchPeriod,
  SearchQuery,
  SearchResult,
} from "../models/search.ts";

/** Same limits as the API. */
export const SEARCH_MIN_LENGTH = 2;
export const SEARCH_MAX_LENGTH = 200;

export const NO_SEARCH_FILTERS: SearchFilters = {
  spaceId: null,
  type: null,
  language: null,
  period: null,
};

/** Longest passage shown in a result; the API can send much longer ones. */
const SNIPPET_LENGTH = 240;
/** Text kept before the first searched word when the start of a passage is cut. */
const SNIPPET_LEAD = 50;
/** Longest excerpt given to the document viewer. */
const VIEWER_EXCERPT_LENGTH = 600;

const PERIOD_DAYS: Record<SearchPeriod, number> = { week: 7, month: 30, year: 365 };

export function countSearchFilters(filters: SearchFilters): number {
  return [filters.spaceId, filters.type, filters.language, filters.period].filter(Boolean).length;
}

/** Builds the `GET /search` path; `now` is the day the period is counted from. */
export function buildSearchPath(query: SearchQuery, page: number, now = new Date()): string {
  const params = new URLSearchParams();
  params.set("q", query.q.trim().slice(0, SEARCH_MAX_LENGTH));
  if (query.spaceId) params.set("spaceId", query.spaceId);
  if (query.type) params.set("type", query.type);
  if (query.language) params.set("language", query.language);
  if (query.period) {
    const from = new Date(now.getTime() - PERIOD_DAYS[query.period] * 24 * 60 * 60 * 1000);
    params.set("from", from.toISOString().slice(0, 10));
  }
  if (page > 1) params.set("page", String(page));
  return `/search?${params.toString()}`;
}

/** Maps an API or network failure on `GET /search` into a UI error state. */
export function classifySearchError(err: unknown): SearchErrorKind {
  if (!(err instanceof Error) || err.name !== "ApiError") return "generic";
  const { status, isNetworkError } = err as Error & { status?: number; isNetworkError?: boolean };
  if (isNetworkError) return "offline";
  switch (status) {
    case 401:
      return "unauthenticated";
    case 403:
      return "forbidden";
    case 429:
      return "tooMany";
    case 503:
    case 504:
      return "unavailable";
    default:
      return "generic";
  }
}

/** Appends a page of results without repeating a document. */
export function mergeSearchResults(
  prev: readonly SearchResult[],
  next: readonly SearchResult[],
): SearchResult[] {
  const seen = new Set(prev.map((r) => r.documentId));
  return [...prev, ...next.filter((r) => !seen.has(r.documentId))];
}

/** Opens the document at the page and zone of a passage, in the version it was read in. */
export function buildSearchResultRoute(
  result: SearchResult,
  passage?: SearchPassage,
): { pathname: "/documents/[id]"; params: { id: string } & Record<string, string> } {
  const params: { id: string } & Record<string, string> = {
    id: result.documentId,
    title: result.title,
    version: passage?.versionId ?? result.versionId,
  };
  if (passage) {
    params.page = String(passage.pageNumber);
    params.pageOrImageId = passage.pageOrImageId;
    params.excerpt = passage.excerpt.trim().slice(0, VIEWER_EXCERPT_LENGTH);
    if (passage.zone) params.zone = JSON.stringify(passage.zone);
  }
  return { pathname: "/documents/[id]", params };
}

export interface TextPart {
  text: string;
  match: boolean;
}

/** Lower case without accents, one character for one character, so positions stay the same. */
export function fold(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const base = text[i].normalize("NFD")[0].toLowerCase();
    out += base.length === 1 ? base : text[i];
  }
  return out;
}

/** Letters have two cases once accents are removed; no `\p{L}`, which not every Hermes build supports. */
export function isWordChar(char: string | undefined): boolean {
  return (
    char !== undefined &&
    ((char >= "0" && char <= "9") || char.toLowerCase() !== char.toUpperCase())
  );
}

export function searchedWords(query: string): string[] {
  const words: string[] = [];
  let word = "";
  for (const char of `${fold(query.normalize("NFC"))} `) {
    if (isWordChar(char)) {
      word += char;
    } else if (word) {
      if (!words.includes(word)) words.push(word);
      word = "";
    }
  }
  const long = words.filter((w) => w.length > 2);
  const selected = long.length > 0 ? long : words;
  return selected.sort((a, b) => b.length - a.length);
}

/** Where a searched word starts a word of the text: "carte" matches "Cartes", not "écarte". */
function findMatches(folded: string, words: readonly string[]): { start: number; end: number }[] {
  const matches: { start: number; end: number }[] = [];
  for (let i = 0; i < folded.length; i += 1) {
    if (!isWordChar(folded[i]) || isWordChar(folded[i - 1])) continue;
    const word = words.find((w) => folded.startsWith(w, i));
    if (word) matches.push({ start: i, end: i + word.length });
  }
  return matches;
}

/** A passage cut around its first searched word, split into plain and highlighted parts. */
export function highlightMatches(
  text: string,
  query: string,
  maxLength = SNIPPET_LENGTH,
): TextPart[] {
  const full = text.normalize("NFC").replace(/\s+/g, " ").trim();
  const words = searchedWords(query);

  let start = 0;
  if (full.length > maxLength) {
    const first = findMatches(fold(full), words)[0]?.start ?? 0;
    if (first > SNIPPET_LEAD) {
      const space = full.indexOf(" ", first - SNIPPET_LEAD);
      start = Math.min(space >= 0 && space < first ? space + 1 : first, full.length - maxLength);
    }
  }
  let shown = full.slice(start, start + maxLength);
  if (start > 0) shown = `…${shown}`;
  if (start + maxLength < full.length) shown = `${shown.trimEnd()}…`;

  const parts: TextPart[] = [];
  let at = 0;
  for (const match of findMatches(fold(shown), words)) {
    if (match.start > at) parts.push({ text: shown.slice(at, match.start), match: false });
    parts.push({ text: shown.slice(match.start, match.end), match: true });
    at = match.end;
  }
  if (at < shown.length) parts.push({ text: shown.slice(at), match: false });
  return parts;
}
