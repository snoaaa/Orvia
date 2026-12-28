import type {
  ChatSummary,
  CitationUnavailableReason,
  Conversation,
  ListConversationsQuery,
  MessageCitation,
  MessageGenerationStatus,
  ReportReason,
  ShareAnswerResult,
} from "@/models/chat";

export const QUESTION_MAX_LENGTH = 4000;
export const QUESTION_MAX_SPACES = 10;
export const REPORT_FEEDBACK_MAX_LENGTH = 2000;
export const CONVERSATION_TITLE_MAX_LENGTH = 191;
export const CONVERSATION_SEARCH_MAX_LENGTH = 200;

const LEGACY_TEMPLATE_SEED_CHATS: Readonly<Record<string, string>> = {
  "1": "Expo Job offer",
  "2": "Existing tools for iOS app tech stack detection",
  "3": "Headless iOS simulator gateway for concurrent testing",
  "4": "Top three.js projects",
  "5": "Austin magician review",
  "6": "Expo agent GitHub bot description",
  "7": "Building an iMessage bot with Claude",
  "8": "Conditional HMR disabling in web frameworks",
  "10": "Optimizing parallel git config queries",
  "11": "Choosing between Tailwind and StyleX",
  "12": "Structuring messages and timelines",
  "13": "SVG morphing animation between shapes",
  "14": "Expo navigation patterns",
  "15": "Debugging Expo CLI",
};

const VALID_REPORT_REASONS: readonly ReportReason[] = [
  "hallucination",
  "toxic",
  "incorrect_citation",
  "irrelevant",
  "incomplete",
  "other",
];

export type ChatServiceErrorCode =
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "validation"
  | "network"
  | "timeout"
  | "aborted"
  | "generation_failed"
  | "server";

export class ChatServiceError extends Error {
  readonly code: ChatServiceErrorCode;
  readonly status?: number;
  readonly serverCode?: string | null;

  constructor(
    code: ChatServiceErrorCode,
    message: string,
    opts: { status?: number; serverCode?: string | null } = {},
  ) {
    super(message);
    this.name = "ChatServiceError";
    this.code = code;
    this.status = opts.status;
    this.serverCode = opts.serverCode;
  }
}

interface ApiErrorLike {
  name: string;
  message: string;
  status: number;
  isNetworkError?: boolean;
  code?: string;
}

function isApiErrorLike(err: unknown): err is ApiErrorLike {
  return (
    err instanceof Error &&
    err.name === "ApiError" &&
    "status" in err &&
    typeof (err as { status: unknown }).status === "number"
  );
}

export function mapChatApiError(err: unknown): ChatServiceError {
  if (err instanceof ChatServiceError) return err;
  if (isApiErrorLike(err)) {
    if (err.code === "ABORTED") {
      return new ChatServiceError("aborted", err.message, { serverCode: err.code });
    }
    if (err.code === "TIMEOUT") {
      return new ChatServiceError("timeout", err.message, { serverCode: err.code });
    }
    if (err.isNetworkError || err.status === 0) {
      return new ChatServiceError("network", err.message, { serverCode: err.code });
    }
    if (err.status === 401) {
      return new ChatServiceError("unauthorized", err.message, {
        status: 401,
        serverCode: err.code,
      });
    }
    if (err.status === 403) {
      return new ChatServiceError("forbidden", err.message, {
        status: 403,
        serverCode: err.code,
      });
    }
    if (err.status === 404) {
      return new ChatServiceError("not_found", err.message, {
        status: 404,
        serverCode: err.code,
      });
    }
    if (err.status === 400 || err.status === 422) {
      return new ChatServiceError("validation", err.message, {
        status: err.status,
        serverCode: err.code,
      });
    }
    return new ChatServiceError("server", err.message, {
      status: err.status,
      serverCode: err.code,
    });
  }
  if (err instanceof Error && err.name === "AbortError") {
    return new ChatServiceError("aborted", err.message);
  }
  if (err instanceof Error) {
    return new ChatServiceError("server", err.message);
  }
  return new ChatServiceError("server", "Unexpected chat error");
}

export function normalizeQuestionInput(question: string): string {
  return question.trim().slice(0, QUESTION_MAX_LENGTH);
}

export function normalizeSpaceIds(spaceIds?: string[]): string[] | undefined {
  if (!spaceIds || spaceIds.length === 0) return undefined;
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of spaceIds) {
    const normalized = raw.trim().toLowerCase();
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      unique.push(normalized);
      if (unique.length >= QUESTION_MAX_SPACES) break;
    }
  }
  return unique.length > 0 ? unique : undefined;
}

export function buildAllSpacesFilter(
  selectedSpaceId: string | null,
  availableSpaceIds: string[],
): string[] | undefined {
  if (selectedSpaceId) {
    return normalizeSpaceIds([selectedSpaceId]);
  }
  if (availableSpaceIds.length > 1) {
    return normalizeSpaceIds(availableSpaceIds);
  }
  return undefined;
}

export function isTerminalGenerationStatus(status: MessageGenerationStatus): boolean {
  return status === "done" || status === "failed";
}

const CODE_SEGMENT_RE = /(```[\s\S]*?```|`[^`\n]+`)/g;
const LEADING_CITATION_RE = /(^|\n)\[([1-9]\d{0,2}(?:[ \t]*,[ \t]*[1-9]\d{0,2})*)\](?!\()[ \t]*/g;
const PROSE_CITATION_RE = /[ \t]*\[([1-9]\d{0,2}(?:[ \t]*,[ \t]*[1-9]\d{0,2})*)\](?!\()/g;

/**
 * Removes inline citation markers like `[1]` or `[1, 2]` from assistant prose
 * while preserving newlines, fenced/inline code blocks, and Markdown links `[label](url)`.
 */
export function stripCitationMarkers(text: string): string {
  if (!text) return "";
  const segments = text.split(CODE_SEGMENT_RE);
  return segments
    .map((segment, index) => {
      // Odd indices are captured code segments; leave code untouched.
      if (index % 2 === 1) return segment;
      return segment
        .replace(LEADING_CITATION_RE, "$1")
        .replace(PROSE_CITATION_RE, "")
        .replace(/ +([,.;:!?])/g, "$1")
        .replace(/[ \t]{2,}/g, " ")
        .replace(/^[ \t]+$/gm, "");
    })
    .join("")
    .trim();
}

/**
 * Enforces the #142 contract invariant: when `notEnoughEvidence` is true,
 * no invented citations or `[n]` citation markers may survive in the message.
 */
export function normalizeAssistantEvidence<T>(input: {
  content: string;
  notEnoughEvidence?: boolean;
  citations?: T[];
}): {
  notEnoughEvidence: boolean;
  content: string;
  citations: T[];
} {
  const notEnoughEvidence = Boolean(input.notEnoughEvidence);
  if (!notEnoughEvidence) {
    const rawCitations = input.citations ?? [];
    const citations = [...rawCitations].sort((a, b) => {
      const ma = (a as { marker?: unknown }).marker;
      const mb = (b as { marker?: unknown }).marker;
      if (typeof ma === "number" && typeof mb === "number") {
        return ma - mb;
      }
      return 0;
    });
    return {
      notEnoughEvidence: false,
      content: input.content,
      citations,
    };
  }
  return {
    notEnoughEvidence: true,
    content: stripCitationMarkers(input.content),
    citations: [],
  };
}

export type CitationTextToken =
  | { type: "text"; value: string }
  | { type: "citation"; marker: number; label: string };

const INLINE_CITATION_TOKEN_RE = /\[([1-9]\d{0,2}(?:[ \t]*,[ \t]*[1-9]\d{0,2})*)\](?!\()/g;

/**
 * Splits a markdown prose text segment into literal text and clickable citation tokens.
 * Only markers present in `validMarkers` become interactive citation tokens so ordinary
 * bracket expressions like `[0]` or `[99]` remain literal text.
 */
export function tokenizeCitationText(
  text: string,
  validMarkers: ReadonlySet<number>,
): CitationTextToken[] {
  if (!text) return [];
  if (validMarkers.size === 0) return [{ type: "text", value: text }];

  const tokens: CitationTextToken[] = [];
  let lastIndex = 0;

  const pushText = (chunk: string) => {
    if (!chunk) return;
    const prev = tokens[tokens.length - 1];
    if (prev && prev.type === "text") {
      prev.value += chunk;
    } else {
      tokens.push({ type: "text", value: chunk });
    }
  };

  for (const match of text.matchAll(INLINE_CITATION_TOKEN_RE)) {
    const fullMatch = match[0];
    const inner = match[1];
    const index = match.index ?? 0;

    const nums = inner
      .split(",")
      .map((part) => Number(part.trim()))
      .filter((n) => Number.isInteger(n) && n >= 1);

    const allValid = nums.length > 0 && nums.every((n) => validMarkers.has(n));
    if (!allValid) {
      continue;
    }

    if (index > lastIndex) {
      pushText(text.slice(lastIndex, index));
    }

    nums.forEach((marker, i) => {
      if (i > 0) {
        pushText(" ");
      }
      tokens.push({ type: "citation", marker, label: `[${marker}]` });
    });

    lastIndex = index + fullMatch.length;
  }

  if (lastIndex < text.length) {
    pushText(text.slice(lastIndex));
  }

  return tokens.length > 0 ? tokens : [{ type: "text", value: text }];
}

export type CitationLocationDisplay =
  | { kind: "page"; page: number }
  | { kind: "id"; label: string };

/**
 * Extracts a 1-based page number from `page_14` / `page-14` / `14`, or preserves
 * non-page image identifiers (e.g. `img_2`) verbatim for UI display (#141).
 */
export function parseCitationPageDisplay(pageOrImageId: string): CitationLocationDisplay {
  const trimmed = pageOrImageId.trim();
  const pageMatch = trimmed.match(/^(?:page[_-]?)?(\d+)$/i);
  if (pageMatch) {
    const parsed = Number(pageMatch[1]);
    if (Number.isInteger(parsed) && parsed >= 1) {
      return { kind: "page", page: parsed };
    }
  }
  return { kind: "id", label: trimmed || "page_1" };
}

/**
 * The notice a citation needs: none while its source can be opened. Anything but a source known to be
 * re-indexing is shown as removed, so the app never promises that a lost document comes back (#279).
 */
export function citationNotice(
  citation: Pick<MessageCitation, "available" | "unavailableReason">,
): CitationUnavailableReason | null {
  if (citation.available) return null;
  return citation.unavailableReason === "reindexing" ? "reindexing" : "removed";
}

function sameAvailability(a: MessageCitation, b: MessageCitation): boolean {
  return a.available === b.available && citationNotice(a) === citationNotice(b);
}

/**
 * Updates whether the sources of the shown answers can be opened, from freshly read messages (#279).
 * Texts, excerpts and order stay as shown. Messages without a change keep their identity, and so does the
 * list when nothing changed, so nothing is drawn again for nothing.
 */
export function refreshCitationAvailability<
  T extends { id: string; citations?: MessageCitation[] },
>(shown: T[], fresh: readonly { id: string; citations?: MessageCitation[] }[]): T[] {
  const freshCitations = new Map(
    fresh.flatMap((message) => (message.citations ?? []).map((c) => [c.id, c] as const)),
  );
  let changed = false;
  const next = shown.map((message) => {
    const outdated = message.citations?.some((c) => {
      const update = freshCitations.get(c.id);
      return update !== undefined && !sameAvailability(c, update);
    });
    if (!outdated) return message;
    changed = true;
    return {
      ...message,
      citations: message.citations?.map((c) => {
        const update = freshCitations.get(c.id);
        return update
          ? { ...c, available: update.available, unavailableReason: update.unavailableReason ?? null }
          : c;
      }),
    };
  });
  return changed ? next : shown;
}

export type DocumentViewerRouteTarget = {
  pathname: "/documents/[id]";
  params: {
    id: string;
    version: string;
    available: string;
    title: string;
    marker: string;
    versionNo?: string;
    pageOrImageId?: string;
    page?: string;
    zone?: string;
    excerpt?: string;
  };
};

/**
 * Builds typed route params to open `#139` DocumentViewer at the cited page/zone.
 * Refuses unavailable sources or missing document IDs so deleted/unauthorized
 * documents are never opened (#127, #139, #141).
 */
export function buildDocumentViewerRouteParams(
  citation: MessageCitation,
): DocumentViewerRouteTarget | null {
  const documentId = citation.documentId?.trim();
  if (!citation.available || !documentId) {
    return null;
  }

  const location = parseCitationPageDisplay(citation.pageOrImageId);
  const versionRef =
    citation.versionId?.trim() ||
    (citation.versionNumber >= 1 ? String(citation.versionNumber) : "latest");

  const params: DocumentViewerRouteTarget["params"] = {
    id: documentId,
    version: versionRef,
    available: "true",
    title: citation.documentName,
    marker: String(citation.marker),
  };

  if (citation.versionNumber >= 1) {
    params.versionNo = String(citation.versionNumber);
  }
  if (citation.pageOrImageId?.trim()) {
    params.pageOrImageId = citation.pageOrImageId.trim();
  }
  if (location.kind === "page") {
    params.page = String(location.page);
  }
  if (citation.zone) {
    params.zone = JSON.stringify(citation.zone);
  }
  if (citation.excerpt?.trim()) {
    params.excerpt = citation.excerpt.trim();
  }

  return {
    pathname: "/documents/[id]",
    params,
  };
}

export function isValidReportReason(value: unknown): value is ReportReason {
  return (
    typeof value === "string" &&
    (VALID_REPORT_REASONS as readonly string[]).includes(value.trim())
  );
}

export function normalizeReportFeedback(feedback?: string): string | undefined {
  if (!feedback) return undefined;
  const trimmed = feedback.trim().slice(0, REPORT_FEEDBACK_MAX_LENGTH);
  return trimmed.length > 0 ? trimmed : undefined;
}

export function formatAnswerForCopy(input: {
  content: string;
  citations?: MessageCitation[];
  notEnoughEvidence?: boolean;
}): string {
  const body = input.content.trim();
  if (!body) return "";
  if (input.notEnoughEvidence || !input.citations || input.citations.length === 0) {
    return body;
  }

  const lines = input.citations.map((c) => {
    const loc = parseCitationPageDisplay(c.pageOrImageId);
    const locText = loc.kind === "page" ? `p. ${loc.page}` : loc.label;
    const versionText = c.versionNumber >= 1 ? `v${c.versionNumber}, ` : "";
    return `[${c.marker}] ${c.documentName} (${versionText}${locText})`;
  });

  return `${body}\n\nSources:\n${lines.join("\n")}`;
}

export function formatAnswerForShare(input: {
  content: string;
  citations?: MessageCitation[];
  notEnoughEvidence?: boolean;
  shareResult?: ShareAnswerResult | null;
  apiBaseUrl?: string;
}): string {
  const shareResult = input.shareResult;
  if (shareResult) {
    const cleanBase = input.apiBaseUrl?.replace(/\/+$/, "");
    const cleanPath = shareResult.sharePath?.trim();
    if (cleanBase && cleanPath && cleanPath.startsWith("/")) {
      const fullUrl = `${cleanBase}${cleanPath}`;
      if (shareResult.shareText?.includes(cleanPath)) {
        return shareResult.shareText.replace(cleanPath, fullUrl);
      }
      const baseText = shareResult.shareText?.trim() || formatAnswerForCopy(input);
      return `${baseText}\n\n${fullUrl}`;
    }
    if (shareResult.shareText?.trim()) {
      return shareResult.shareText.trim();
    }
  }
  return formatAnswerForCopy(input);
}

/**
 * Identifies the starter template's hardcoded dummy conversations so legacy
 * persisted entries never leak into Orvia conversation history (#144).
 */
export function isLegacyTemplateSeedChat(item: {
  id?: string | null;
  title?: string | null;
}): boolean {
  const id = item.id?.trim();
  const title = item.title?.trim();
  if (!id || !title) return false;
  return LEGACY_TEMPLATE_SEED_CHATS[id] === title;
}

export function stripLegacySeedChats<
  T extends { id?: string | null; title?: string | null },
>(items: readonly T[]): { cleaned: T[]; removedAny: boolean } {
  const cleaned = items.filter((item) => !isLegacyTemplateSeedChat(item));
  return {
    cleaned,
    removedAny: cleaned.length !== items.length,
  };
}

export function normalizeConversationTitle(raw: string): string {
  return raw
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, CONVERSATION_TITLE_MAX_LENGTH);
}

export function computeDaysAgoFromIso(
  dateInput?: string | Date | null,
  nowMs: number = Date.now(),
): number {
  if (!dateInput) return 0;
  const parsedMs =
    dateInput instanceof Date ? dateInput.getTime() : Date.parse(dateInput);
  if (!Number.isFinite(parsedMs)) return 0;
  const diffMs = Math.max(0, nowMs - parsedMs);
  return Math.floor(diffMs / 86_400_000);
}

export function buildListConversationsSearchParams(
  query: ListConversationsQuery = {},
): string {
  const params = new URLSearchParams();
  if (query.page !== undefined && Number.isFinite(query.page) && query.page >= 1) {
    params.set("page", String(Math.floor(query.page)));
  }
  if (query.limit !== undefined && Number.isFinite(query.limit) && query.limit >= 1) {
    params.set("limit", String(Math.min(100, Math.max(1, Math.floor(query.limit)))));
  }
  const cleanSpaceId = query.spaceId?.trim();
  if (cleanSpaceId) {
    params.set("spaceId", cleanSpaceId);
  }
  const cleanQuery = query.q?.trim().slice(0, CONVERSATION_SEARCH_MAX_LENGTH);
  if (cleanQuery) {
    params.set("q", cleanQuery);
  }
  return params.toString();
}

export function mapConversationToChatSummary(
  conv: Conversation,
  nowMs: number = Date.now(),
): ChatSummary {
  const recencyTimestamp = conv.updatedAt ?? conv.createdAt ?? null;
  return {
    id: conv.id,
    userId: conv.userId,
    title: conv.title,
    daysAgo: computeDaysAgoFromIso(recencyTimestamp, nowMs),
    starred: false,
    spaceId: conv.spaceId ?? null,
    spaceName: conv.spaceName ?? null,
    messageCount: conv.messageCount,
    createdAt: conv.createdAt,
    updatedAt: conv.updatedAt,
  };
}

export function sortChatsByRecency<
  T extends { updatedAt?: string; createdAt?: string; daysAgo: number; id: string },
>(chats: readonly T[]): T[] {
  return [...chats].sort((a, b) => {
    const aMs = Date.parse(a.updatedAt ?? a.createdAt ?? "");
    const bMs = Date.parse(b.updatedAt ?? b.createdAt ?? "");
    const aValid = Number.isFinite(aMs);
    const bValid = Number.isFinite(bMs);
    if (aValid && bValid && aMs !== bMs) {
      return bMs - aMs;
    }
    if (aValid !== bValid) {
      return bValid ? 1 : -1;
    }
    if (a.daysAgo !== b.daysAgo) {
      return a.daysAgo - b.daysAgo;
    }
    return a.id.localeCompare(b.id);
  });
}
