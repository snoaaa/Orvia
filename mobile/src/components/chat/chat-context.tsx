import type { ReportReason } from "@/models/chat";
import type { Space } from "@/models/space";
import { createContext, use } from "react";
import type { StreamingStore } from "./streaming-store";
import type { ChatMessage } from "./types";

export type ChatSpaceFilterState = {
  spaces: Space[];
  selectedSpaceId: string | null;
  selectedSpace: Space | null;
  isLoading: boolean;
  error: string | null;
  requiresAuth?: boolean;
  selectSpace: (spaceId: string | null) => void;
  refreshSpaces: () => void;
};

export type AnswerReportSubmitResult = {
  ok: boolean;
  error?: string;
};

export type ChatContextValue = {
  messages: ChatMessage[];
  input: string;
  setInput: (value: string) => void;
  isGenerating: boolean;
  isLoadingHistory?: boolean;
  canSend?: boolean;
  canSave?: boolean;
  canReport?: boolean;
  copiedMessageId?: string | null;
  savingMessageIds?: string[];
  sharingMessageIds?: string[];
  onSend: () => void;
  /** Stops following the answer on this device; the server keeps generating (#259). */
  onStop?: () => void;
  /** Fetches the answer of a stopped message from the server (#259). */
  onShowFullAnswer?: (messageId: string) => void;
  onRetryMessage?: (messageId: string) => void;
  onSearchAllSpaces?: (question: string) => void;
  onCopyMessage?: (messageId: string) => void;
  onToggleSaveMessage?: (messageId: string) => void;
  onShareMessage?: (messageId: string) => void;
  onReportMessage?: (
    messageId: string,
    reason: ReportReason,
    feedback?: string,
  ) => Promise<AnswerReportSubmitResult>;
  /** Reads again whether the sources of the shown answers can be opened (#279). */
  onRefreshSources?: () => Promise<void>;
  /** Cancels a question asked offline that is not sent yet (#289). */
  onCancelQueued?: (queueId: string) => void;
  /** Sends again a question asked offline that the API refused (#289). */
  onRetryQueued?: (queueId: string) => void;
  onNewChat?: () => void;
  streamingStore: StreamingStore;
  error?: Error | null;
  onDismissError?: () => void;
  spaceFilter?: ChatSpaceFilterState;
};

const ChatContext = createContext<ChatContextValue | null>(null);

export const ChatProvider = ChatContext.Provider;

export function useChatContext() {
  const ctx = use(ChatContext);
  if (!ctx) throw new Error("useChatContext must be used within <Chat>");
  return ctx;
}
