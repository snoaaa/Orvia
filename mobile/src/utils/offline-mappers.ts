import type {
  Conversation,
  ConversationDetail,
  ConversationMessage,
  MessageCitation,
  SavedAnswer,
} from "@/models/chat";
import type { Space } from "@/models/space";

/**
 * Pure mapping helpers between API models and the rows of the local SQLite cache (#286).
 * No Expo import here so they can be unit tested with `node --test`.
 *
 * Every row carries the `user_id` of the signed-in user and is only ever read back for that same user.
 * `sync_status` is `synced` for rows copied from the server; `server_updated_at` is the server `updatedAt`.
 */

export type SyncStatus = "synced" | "pending" | "conflict";

export interface SpaceRow {
  id: string;
  user_id: string;
  name: string;
  description: string | null;
  language: string | null;
  school_id: string | null;
  sync_status: SyncStatus;
  server_updated_at: string | null;
  updated_at: string;
}

export interface ConversationRow {
  id: string;
  user_id: string;
  space_id: string | null;
  space_name: string | null;
  title: string;
  message_count: number | null;
  created_at: string | null;
  sync_status: SyncStatus;
  server_updated_at: string | null;
  updated_at: string;
}

export interface MessageRow {
  id: string;
  user_id: string;
  conversation_id: string;
  role: string;
  content: string;
  model_used: string | null;
  status: string | null;
  not_enough_evidence: number;
  sync_status: SyncStatus;
  server_updated_at: string | null;
  created_at: string;
}

export interface ReferenceRow {
  id: string;
  user_id: string;
  message_id: string;
  conversation_id: string;
  marker: number;
  document_id: string;
  version_id: string;
  document_name: string;
  version_number: number;
  page_or_image_id: string;
  excerpt: string;
  zone_json: string | null;
  available: number;
  unavailable_reason: string | null;
}

export interface SavedAnswerRow {
  id: string;
  user_id: string;
  message_id: string;
  conversation_id: string | null;
  conversation_title: string | null;
  message_json: string | null;
  sync_status: SyncStatus;
  server_updated_at: string | null;
  created_at: string;
}

export function spaceToRow(space: Space, userId: string, nowIso: string): SpaceRow {
  return {
    id: space.id,
    user_id: userId,
    name: space.name,
    description: space.description ?? null,
    language: space.language ?? null,
    school_id: space.schoolId ?? null,
    sync_status: "synced",
    server_updated_at: space.updatedAt ?? null,
    updated_at: space.updatedAt ?? nowIso,
  };
}

export function rowToSpace(row: SpaceRow): Space {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    language: row.language,
    schoolId: row.school_id ?? undefined,
    updatedAt: row.updated_at,
  };
}

export function conversationToRow(
  conversation: Conversation,
  userId: string,
  nowIso: string,
): ConversationRow {
  return {
    id: conversation.id,
    user_id: userId,
    space_id: conversation.spaceId ?? null,
    space_name: conversation.spaceName ?? null,
    title: conversation.title,
    message_count: conversation.messageCount ?? null,
    created_at: conversation.createdAt ?? null,
    sync_status: "synced",
    server_updated_at: conversation.updatedAt ?? null,
    updated_at: conversation.updatedAt ?? nowIso,
  };
}

export function rowToConversation(row: ConversationRow): Conversation {
  return {
    id: row.id,
    userId: row.user_id,
    spaceId: row.space_id ?? "",
    spaceName: row.space_name ?? undefined,
    title: row.title,
    messageCount: row.message_count ?? undefined,
    createdAt: row.created_at ?? undefined,
    updatedAt: row.server_updated_at ?? row.updated_at,
  };
}

export function messageToRow(
  message: ConversationMessage,
  conversationId: string,
  userId: string,
  nowIso: string,
): MessageRow {
  return {
    id: message.id,
    user_id: userId,
    conversation_id: conversationId,
    role: message.role,
    content: message.content,
    model_used: message.modelUsed ?? null,
    status: message.status ?? null,
    not_enough_evidence: message.notEnoughEvidence ? 1 : 0,
    sync_status: "synced",
    server_updated_at: message.updatedAt ?? null,
    created_at: message.createdAt ?? nowIso,
  };
}

export function rowToMessage(row: MessageRow, citations: MessageCitation[] = []): ConversationMessage {
  const message: ConversationMessage = {
    id: row.id,
    conversationId: row.conversation_id,
    role: row.role as ConversationMessage["role"],
    content: row.content,
    status: (row.status ?? "done") as ConversationMessage["status"],
    createdAt: row.created_at,
  };
  if (row.model_used) message.modelUsed = row.model_used;
  if (row.not_enough_evidence === 1) message.notEnoughEvidence = true;
  if (row.server_updated_at) message.updatedAt = row.server_updated_at;
  if (citations.length > 0) message.citations = citations;
  return message;
}

export function citationToRow(
  citation: MessageCitation,
  messageId: string,
  conversationId: string,
  userId: string,
): ReferenceRow {
  return {
    id: citation.id,
    user_id: userId,
    message_id: messageId,
    conversation_id: conversationId,
    marker: citation.marker,
    document_id: citation.documentId,
    version_id: citation.versionId,
    document_name: citation.documentName,
    version_number: citation.versionNumber,
    page_or_image_id: citation.pageOrImageId,
    excerpt: citation.excerpt,
    zone_json: citation.zone ? JSON.stringify(citation.zone) : null,
    available: citation.available ? 1 : 0,
    unavailable_reason: citation.unavailableReason ?? null,
  };
}

function parseZone(raw: string | null): MessageCitation["zone"] {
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
    // A corrupted zone only loses the highlight, never the citation itself.
  }
  return null;
}

export function rowToCitation(row: ReferenceRow): MessageCitation {
  const citation: MessageCitation = {
    id: row.id,
    marker: row.marker,
    documentId: row.document_id,
    versionId: row.version_id,
    documentName: row.document_name,
    versionNumber: row.version_number,
    pageOrImageId: row.page_or_image_id,
    excerpt: row.excerpt,
    zone: parseZone(row.zone_json),
    available: row.available === 1,
  };
  if (row.unavailable_reason === "reindexing" || row.unavailable_reason === "removed") {
    citation.unavailableReason = row.unavailable_reason;
  }
  return citation;
}

export function savedAnswerToRow(
  answer: SavedAnswer,
  userId: string,
  nowIso: string,
): SavedAnswerRow {
  return {
    id: answer.id,
    user_id: userId,
    message_id: answer.messageId,
    conversation_id: answer.conversationId ?? null,
    conversation_title: answer.conversationTitle ?? null,
    message_json: answer.message ? JSON.stringify(answer.message) : null,
    sync_status: "synced",
    server_updated_at: answer.updatedAt ?? null,
    created_at: answer.createdAt ?? nowIso,
  };
}

export function rowToSavedAnswer(row: SavedAnswerRow): SavedAnswer {
  let message: ConversationMessage | undefined;
  if (row.message_json) {
    try {
      message = JSON.parse(row.message_json) as ConversationMessage;
    } catch {
      message = undefined;
    }
  }
  return {
    id: row.id,
    userId: row.user_id,
    messageId: row.message_id,
    conversationId: row.conversation_id ?? undefined,
    conversationTitle: row.conversation_title ?? undefined,
    message,
    createdAt: row.created_at,
    updatedAt: row.server_updated_at ?? undefined,
  };
}

/** Rebuild a conversation with its messages (oldest first) and their citations (by marker). */
export function buildConversationDetail(
  conversationRow: ConversationRow,
  messageRows: MessageRow[],
  referenceRows: ReferenceRow[],
): ConversationDetail {
  const byMessage = new Map<string, MessageCitation[]>();
  for (const ref of referenceRows) {
    const list = byMessage.get(ref.message_id) ?? [];
    list.push(rowToCitation(ref));
    byMessage.set(ref.message_id, list);
  }
  const messages = [...messageRows]
    .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))
    .map((row) =>
      rowToMessage(
        row,
        (byMessage.get(row.id) ?? []).sort((a, b) => a.marker - b.marker),
      ),
    );
  return { ...rowToConversation(conversationRow), messages };
}

export interface FlattenedDetail {
  conversation: ConversationRow;
  messages: MessageRow[];
  references: ReferenceRow[];
}

export function flattenConversationDetail(
  detail: ConversationDetail,
  userId: string,
  nowIso: string,
): FlattenedDetail {
  const messages = detail.messages ?? [];
  return {
    conversation: {
      ...conversationToRow(detail, userId, nowIso),
      message_count: detail.messageCount ?? messages.length,
    },
    messages: messages.map((m) => messageToRow(m, detail.id, userId, nowIso)),
    references: messages.flatMap((m) =>
      (m.citations ?? []).map((c) => citationToRow(c, m.id, detail.id, userId)),
    ),
  };
}

interface ErrorWithCode {
  code?: unknown;
}

function errorCode(err: unknown): string | undefined {
  const code = (err as ErrorWithCode | null)?.code;
  return typeof code === "string" ? code : undefined;
}

/** Only a lost connection reads the cache; 401/403/404 and server errors must surface as they are. */
export function shouldFallbackToCache(err: unknown): boolean {
  const code = errorCode(err);
  return code === "network" || code === "timeout";
}

/** The conversation is gone or no longer shared with this user: drop it from the device. */
export function shouldEvictFromCache(err: unknown): boolean {
  const code = errorCode(err);
  return code === "forbidden" || code === "not_found";
}

/**
 * A conversation list can be answered from the cache only when it is the plain first page: a search, a
 * space filter or a later page would show wrong or partial results. Writing to the cache has no such
 * limit: every list the user sees is stored (rows are upserted by id).
 */
export function canServeConversationListFromCache(query: {
  page?: number;
  q?: string;
  spaceId?: string;
}): boolean {
  return !query.q?.trim() && !query.spaceId && (!query.page || query.page === 1);
}
