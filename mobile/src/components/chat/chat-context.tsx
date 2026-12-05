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

export type ChatContextValue = {
  messages: ChatMessage[];
  input: string;
  setInput: (value: string) => void;
  isGenerating: boolean;
  canSend?: boolean;
  onSend: () => void;
  onRetryMessage?: (messageId: string) => void;
  onSearchAllSpaces?: (question: string) => void;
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
