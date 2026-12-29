/**
 * Search on the device (#288, §7.1): conversations, messages, reference excerpts and downloaded documents that the
 * offline cache (#286/#287) holds for the signed-in user. Pure and free of Expo imports, so `node --test` runs it, and
 * the same code serves the SQLite and the web (`localStorage`) adapters.
 *
 * Two steps, always in this order: `filterSearchableRows` removes what the user may no longer see, then
 * `searchOfflineRows` matches and ranks what is left. Matching is the one of the online search screen: case and accents
 * ignored, every typed word must start a word of the text ("carte" finds "Cartes", not "écarte").
 */
import type { SearchPassage, SearchResult } from "../models/search.ts";
import { fold, isWordChar, searchedWords } from "./search-helpers.ts";

export const LOCAL_SEARCH_LIMIT = 30;
/** Passages listed under one document, like the API. */
export const LOCAL_PASSAGES_PER_DOCUMENT = 5;

const TITLE_WEIGHT = 3;
const EXCERPT_WEIGHT = 1.5;
const MESSAGE_WEIGHT = 1;

export interface LocalConversationRow {
  id: string;
  user_id: string;
  space_id: string | null;
  title: string;
  updated_at: string;
}

export interface LocalMessageRow {
  id: string;
  user_id: string;
  conversation_id: string;
  role: string;
  content: string;
  status: string | null;
  created_at: string;
}

export interface LocalReferenceRow {
  id: string;
  user_id: string;
  conversation_id: string;
  document_id: string;
  version_id: string;
  document_name: string;
  page_or_image_id: string;
  excerpt: string;
  zone_json: string | null;
  available: number;
  unavailable_reason: string | null;
}

export interface LocalDocumentRow {
  documentId: string;
  spaceId: string;
  title: string;
  versionId: string;
  mimeType: string;
  localUri: string;
}

/** Preference holding how many spaces the cached list had when it was complete (0 or absent: not known complete). */
export function spacesCacheCompleteKey(userId: string): string {
  return `offline_spaces_complete:${userId}`;
}

/**
 * The cached spaces list is "known complete" only when the last full read stored a count that still equals the rows
 * cached now. A partial read, a wipe or two reads racing each other all break the equality, so they never hide anything.
 */
export function isSpacesCacheComplete(flag: string | null, cachedCount: number): boolean {
  const stored = Number(flag);
  return Number.isInteger(stored) && stored > 0 && stored === cachedCount;
}

/** Row of a downloaded document as the search reads it. */
export function toLocalDocumentRow(document: {
  documentId: string;
  spaceId: string;
  title: string;
  versionId: string;
  mimeType: string;
  localUri: string;
}): LocalDocumentRow {
  return {
    documentId: document.documentId,
    spaceId: document.spaceId,
    title: document.title,
    versionId: document.versionId,
    mimeType: document.mimeType,
    localUri: document.localUri,
  };
}

export interface LocalOfflineSpace {
  spaceId: string;
  spaceName: string;
  /** `off` means the user stopped keeping the space offline. */
  state: string;
}

/** Everything the local search reads, as stored for one user. */
export interface OfflineSearchRows {
  conversations: LocalConversationRow[];
  messages: LocalMessageRow[];
  references: LocalReferenceRow[];
  documents: LocalDocumentRow[];
  offlineSpaces: LocalOfflineSpace[];
  /** The spaces list cached from `GET /documents/spaces`. */
  cachedSpaces: { id: string; name: string }[];
  /** True only when that cached list holds every page of the user's spaces (the API said `total <= data.length`). */
  spacesCacheComplete: boolean;
}

/** Message states that never hold an answer worth finding. */
const UNFINISHED_STATUSES = new Set(["pending", "generating", "streaming", "failed"]);

/**
 * Keeps only what the signed-in user may still see (#288):
 * - rows of another user, or without an owner, are dropped;
 * - a conversation whose space is not in the cached spaces list is hidden, but only when that list is known to be
 *   complete and not empty; a partial or empty list hides nothing (the 403/404 eviction already removes lost
 *   conversations when they are opened or listed online);
 * - messages and references follow their conversation, unfinished messages are dropped, and so are references flagged
 *   unavailable (removed or being re-indexed);
 * - a downloaded document must belong to a space still kept offline (and, with a complete cache, still readable).
 */
export function filterSearchableRows(rows: OfflineSearchRows, userId: string | null): OfflineSearchRows {
  const empty: OfflineSearchRows = {
    conversations: [],
    messages: [],
    references: [],
    documents: [],
    offlineSpaces: [],
    cachedSpaces: [],
    spacesCacheComplete: false,
  };
  if (!userId) return empty;

  const knownSpaceIds =
    rows.spacesCacheComplete && rows.cachedSpaces.length > 0
      ? new Set(rows.cachedSpaces.map((space) => space.id))
      : null;

  const conversations = rows.conversations.filter(
    (c) => c.user_id === userId && (!knownSpaceIds || !c.space_id || knownSpaceIds.has(c.space_id)),
  );
  const conversationIds = new Set(conversations.map((c) => c.id));

  const messages = rows.messages.filter(
    (m) =>
      m.user_id === userId &&
      conversationIds.has(m.conversation_id) &&
      (m.role === "user" || m.role === "assistant") &&
      !(m.status && UNFINISHED_STATUSES.has(m.status)),
  );
  const references = rows.references.filter(
    (r) =>
      r.user_id === userId &&
      conversationIds.has(r.conversation_id) &&
      r.available === 1 &&
      !r.unavailable_reason,
  );

  const offlineSpaces = rows.offlineSpaces.filter((s) => s.state !== "off");
  const keptSpaceIds = new Set(offlineSpaces.map((s) => s.spaceId));
  const documents = rows.documents.filter(
    (d) =>
      Boolean(d.localUri) &&
      keptSpaceIds.has(d.spaceId) &&
      (!knownSpaceIds || knownSpaceIds.has(d.spaceId)),
  );

  return {
    conversations,
    messages,
    references,
    documents,
    offlineSpaces,
    cachedSpaces: rows.cachedSpaces,
    spacesCacheComplete: rows.spacesCacheComplete,
  };
}

export interface LocalConversationHit {
  conversationId: string;
  title: string;
  spaceId: string | null;
  updatedAt: string;
  /** The text to show with the words highlighted: the best message, or the title. */
  snippet: string;
  matchedIn: "title" | "message";
  /** How many messages of the conversation match. */
  messageMatches: number;
  score: number;
}

export interface LocalDocumentHit {
  /** Shaped like an online result, so the same card shows it. */
  result: SearchResult;
  /** The file is on the device: the viewer can open it with no network. */
  downloaded: boolean;
  /** A conversation that cites this document: where a non-downloaded result opens. */
  conversationId: string | null;
  /** One entry per `result.passages`: the conversation that cited it, and whether the downloaded file is that version. */
  passageSources: { conversationId: string; viewable: boolean }[];
  score: number;
}

export interface LocalSearchResults {
  conversations: LocalConversationHit[];
  documents: LocalDocumentHit[];
}

export const NO_LOCAL_RESULTS: LocalSearchResults = { conversations: [], documents: [] };

/** 0 when a typed word is missing from the text, else a positive score (more occurrences and the whole phrase rank higher). */
export function matchScore(text: string, query: string): number {
  const words = searchedWords(query);
  if (words.length === 0 || !text) return 0;
  const folded = fold(text.normalize("NFC"));
  const counts = new Map<string, number>();
  for (let i = 0; i < folded.length; i += 1) {
    if (!isWordChar(folded[i]) || isWordChar(folded[i - 1])) continue;
    for (const word of words) {
      if (folded.startsWith(word, i)) counts.set(word, (counts.get(word) ?? 0) + 1);
    }
  }
  if (words.some((word) => !counts.has(word))) return 0;

  let occurrences = 0;
  for (const count of counts.values()) occurrences += Math.min(count, 3);
  const phrase = fold(query.normalize("NFC")).replace(/\s+/g, " ").trim();
  return 1 + occurrences * 0.1 + (words.length > 1 && folded.replace(/\s+/g, " ").includes(phrase) ? 1 : 0);
}

function parsePageNumber(pageOrImageId: string): number {
  const match = pageOrImageId.trim().match(/^(?:page[_-]?)?(\d+)$/i);
  return match ? Math.max(1, Number(match[1])) : 1;
}

function parseZone(raw: string | null): SearchPassage["zone"] {
  if (!raw) return null;
  try {
    const zone = JSON.parse(raw) as Record<string, unknown>;
    if (
      typeof zone.x === "number" &&
      typeof zone.y === "number" &&
      typeof zone.width === "number" &&
      typeof zone.height === "number"
    ) {
      return { x: zone.x, y: zone.y, width: zone.width, height: zone.height };
    }
  } catch {
    // A damaged zone only loses the highlight.
  }
  return null;
}

function searchConversations(
  rows: OfflineSearchRows,
  query: string,
  spaceId: string | null,
): LocalConversationHit[] {
  const messagesByConversation = new Map<string, LocalMessageRow[]>();
  for (const message of rows.messages) {
    const list = messagesByConversation.get(message.conversation_id) ?? [];
    list.push(message);
    messagesByConversation.set(message.conversation_id, list);
  }

  const hits: LocalConversationHit[] = [];
  for (const conversation of rows.conversations) {
    if (spaceId && conversation.space_id !== spaceId) continue;

    const titleScore = matchScore(conversation.title, query) * TITLE_WEIGHT;
    let best: { text: string; score: number } | null = null;
    let messageMatches = 0;
    for (const message of messagesByConversation.get(conversation.id) ?? []) {
      const score = matchScore(message.content, query) * MESSAGE_WEIGHT;
      if (score === 0) continue;
      messageMatches += 1;
      if (!best || score > best.score) best = { text: message.content, score };
    }
    if (titleScore === 0 && !best) continue;

    const inTitle = titleScore > 0 && titleScore >= (best?.score ?? 0);
    hits.push({
      conversationId: conversation.id,
      title: conversation.title,
      spaceId: conversation.space_id,
      updatedAt: conversation.updated_at,
      snippet: inTitle || !best ? conversation.title : best.text,
      matchedIn: inTitle ? "title" : "message",
      messageMatches,
      score: Math.max(titleScore, best?.score ?? 0) + Math.min(messageMatches, 5) * 0.05,
    });
  }
  return hits
    .sort((a, b) => b.score - a.score || b.updatedAt.localeCompare(a.updatedAt) || a.conversationId.localeCompare(b.conversationId))
    .slice(0, LOCAL_SEARCH_LIMIT);
}

function searchDocuments(
  rows: OfflineSearchRows,
  query: string,
  spaceId: string | null,
): LocalDocumentHit[] {
  const spaceNames = new Map<string, string>();
  for (const space of rows.cachedSpaces) spaceNames.set(space.id, space.name);
  for (const space of rows.offlineSpaces) spaceNames.set(space.spaceId, space.spaceName);

  interface Entry {
    document: LocalDocumentRow | null;
    references: LocalReferenceRow[];
  }
  const entries = new Map<string, Entry>();
  for (const document of rows.documents) {
    entries.set(document.documentId, { document, references: [] });
  }
  for (const reference of rows.references) {
    const entry = entries.get(reference.document_id) ?? { document: null, references: [] };
    entry.references.push(reference);
    entries.set(reference.document_id, entry);
  }

  const hits: LocalDocumentHit[] = [];
  for (const [documentId, entry] of entries) {
    const { document } = entry;
    // Without a downloaded copy the space of a cited document is unknown: it cannot match a space filter.
    if (spaceId && document?.spaceId !== spaceId) continue;

    const title = document?.title ?? entry.references[0]?.document_name ?? "";
    const spaceName = document ? (spaceNames.get(document.spaceId) ?? "") : "";
    const titleScore = matchScore(title, query);
    const titleAndSpaceScore = titleScore > 0 ? 0 : matchScore(`${title} ${spaceName}`, query);
    const nameWeighted =
      titleScore > 0 ? titleScore * TITLE_WEIGHT : titleAndSpaceScore > 0 ? titleAndSpaceScore * EXCERPT_WEIGHT : 0;

    // The same cited passage appears under every answer that cites it: list it once.
    const seen = new Set<string>();
    const found: { reference: LocalReferenceRow; score: number }[] = [];
    for (const reference of entry.references) {
      const key = `${reference.version_id}|${reference.page_or_image_id}|${reference.excerpt}`;
      if (seen.has(key)) continue;
      const score = matchScore(reference.excerpt, query);
      if (score === 0) continue;
      seen.add(key);
      found.push({ reference, score });
    }
    if (nameWeighted === 0 && found.length === 0) continue;

    found.sort((a, b) => b.score - a.score);
    const top = found.slice(0, LOCAL_PASSAGES_PER_DOCUMENT);
    const firstReference = entry.references[0];
    const downloadedVersionId = document?.versionId ?? null;

    hits.push({
      result: {
        documentId,
        title,
        spaceId: document?.spaceId ?? "",
        spaceName,
        schoolName: "",
        versionId: document?.versionId ?? firstReference?.version_id ?? "",
        mimeType: document?.mimeType ?? "",
        createdAt: "",
        passageCount: found.length,
        passages: top.map(({ reference }) => ({
          versionId: reference.version_id,
          pageNumber: parsePageNumber(reference.page_or_image_id),
          pageOrImageId: reference.page_or_image_id,
          sectionTitle: null,
          excerpt: reference.excerpt,
          zone: parseZone(reference.zone_json),
        })),
      },
      downloaded: document !== null,
      conversationId: firstReference?.conversation_id ?? null,
      passageSources: top.map(({ reference }) => ({
        conversationId: reference.conversation_id,
        viewable: downloadedVersionId !== null && reference.version_id === downloadedVersionId,
      })),
      score: nameWeighted + found.reduce((sum, item) => sum + item.score * EXCERPT_WEIGHT, 0),
    });
  }
  return hits
    .sort(
      (a, b) =>
        b.score - a.score ||
        a.result.title.localeCompare(b.result.title) ||
        a.result.documentId.localeCompare(b.result.documentId),
    )
    .slice(0, LOCAL_SEARCH_LIMIT);
}

/**
 * Searches already filtered rows (`filterSearchableRows`). Conversations and documents come back ranked, at most
 * `LOCAL_SEARCH_LIMIT` of each. `spaceId` limits both to one space; the other online filters do not exist locally.
 */
export function searchOfflineRows(
  rows: OfflineSearchRows,
  query: string,
  options: { spaceId?: string | null } = {},
): LocalSearchResults {
  const text = query.trim();
  if (searchedWords(text).length === 0) return NO_LOCAL_RESULTS;
  const spaceId = options.spaceId ?? null;
  return {
    conversations: searchConversations(rows, text, spaceId),
    documents: searchDocuments(rows, text, spaceId),
  };
}
