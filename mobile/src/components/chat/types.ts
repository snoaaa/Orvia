import type { MessageCitation } from "@/models/chat";

export type ChatMessageStatus =
  | "pending"
  | "generating"
  | "streaming"
  | "done"
  /** The user pressed Stop: the text received so far is kept, the server still stores the full answer (#259). */
  | "stopped"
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
  /** Id of the answer on the server, known once the stream started: what "Show full answer" polls (#259). */
  streamMessageId?: string;
  spaceName?: string | null;
  notEnoughEvidence?: boolean;
  citations?: MessageCitation[];
  modelUsed?: string;
  savedAnswerId?: string | null;
  reported?: boolean;
  /** Set on a question asked offline that is not sent yet (#289). */
  queue?: {
    id: string;
    state: "queued" | "sending" | "failed";
    errorCode: string | null;
    canCancel: boolean;
  };
};
