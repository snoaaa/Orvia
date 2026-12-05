import type { CitationZone } from "./document";

export type MessageGenerationStatus =
  | "pending"
  | "generating"
  | "done"
  | "failed";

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

export interface ChatMessageItem {
  id: string;
  conversationId?: string;
  role: "user" | "assistant";
  content: string;
  createdAt?: string;
}

export interface ChatSummary {
  id: string;
  title: string;
  daysAgo: number;
  starred: boolean;
  spaceId?: string | null;
  updatedAt?: string;
}

export type ChatFilter = "all" | "starred";
