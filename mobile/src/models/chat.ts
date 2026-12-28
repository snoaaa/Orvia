import type { CitationZone } from "./document";

export type MessageGenerationStatus =
  | "pending"
  | "generating"
  | "done"
  | "failed";

/**
 * Why a source cannot be opened (#279): `reindexing` comes back by itself, `removed` was deleted or is no
 * longer shared with the reader. Older servers do not send it.
 */
export type CitationUnavailableReason = "reindexing" | "removed";

export interface MessageCitation {
  id: string;
  marker: number;
  documentId: string;
  versionId: string;
  documentName: string;
  versionNumber: number;
  pageOrImageId: string;
  excerpt: string;
  zone: CitationZone | null;
  available: boolean;
  unavailableReason?: CitationUnavailableReason | null;
}

export interface ConversationMessage {
  id: string;
  conversationId: string;
  role: "user" | "assistant" | "system";
  content: string;
  modelUsed?: string;
  status: MessageGenerationStatus;
  notEnoughEvidence?: boolean;
  citations?: MessageCitation[];
  createdAt?: string;
  updatedAt?: string;
}

export interface MessageGenerationStatusResult {
  messageId: string;
  conversationId: string;
  status: MessageGenerationStatus;
  ready: boolean;
  modelUsed?: string;
  errorCode?: string | null;
  updatedAt?: string;
  answer?: ConversationMessage | null;
}

export interface Conversation {
  id: string;
  userId: string;
  spaceId: string;
  spaceName?: string;
  title: string;
  messageCount?: number;
  createdAt?: string;
  updatedAt?: string;
}

export interface ConversationDetail extends Conversation {
  messages: ConversationMessage[];
}

export const REPORT_REASONS = [
  "hallucination",
  "toxic",
  "incorrect_citation",
  "irrelevant",
  "incomplete",
  "other",
] as const;

export type ReportReason = (typeof REPORT_REASONS)[number];

export interface SavedAnswer {
  id: string;
  userId: string;
  messageId: string;
  conversationId?: string;
  conversationTitle?: string;
  message?: ConversationMessage;
  createdAt?: string;
  updatedAt?: string;
}

export interface PaginatedSavedAnswers {
  data: SavedAnswer[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export interface ShareAnswerResult {
  messageId: string;
  shareToken: string;
  sharePath: string;
  shareText: string;
  expiresAt?: string;
}

export interface AnswerReport {
  id: string;
  messageId: string;
  userId: string;
  reason: ReportReason | string;
  feedback?: string | null;
  conversationId?: string;
  schoolId?: string;
  messageContent?: string;
  createdAt?: string;
  updatedAt?: string;
}

export const CONVERSATION_TITLE_MAX_LENGTH = 191;

export interface ListConversationsQuery {
  page?: number;
  limit?: number;
  spaceId?: string;
  q?: string;
}

export interface PaginatedConversations {
  data: Conversation[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export interface ChatMessageItem {
  id: string;
  conversationId?: string;
  role: "user" | "assistant";
  content: string;
  createdAt?: string;
}

export interface ChatSummary {
  id: string;
  userId?: string;
  title: string;
  daysAgo: number;
  starred: boolean;
  spaceId?: string | null;
  spaceName?: string | null;
  messageCount?: number;
  createdAt?: string;
  updatedAt?: string;
}

export type ChatFilter = "all" | "space";
