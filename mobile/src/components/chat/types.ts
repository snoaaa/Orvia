import type { MessageCitation } from "@/models/chat";

export type ChatMessageStatus =
  | "pending"
  | "generating"
  | "streaming"
  | "done"
  | "failed";

export type ChatMessage = {
  id: string;
  clientKey?: string;
  conversationId?: string;
  role: "user" | "assistant";
  content: string;
  status?: ChatMessageStatus;
  errorMessage?: string | null;
  retryQuestion?: string;
  spaceName?: string | null;
  notEnoughEvidence?: boolean;
  citations?: MessageCitation[];
  modelUsed?: string;
  savedAnswerId?: string | null;
  reported?: boolean;
};
