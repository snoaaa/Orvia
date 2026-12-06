import type { ChatMessageItem, ChatSummary } from "@/models/chat";
import { stripLegacySeedChats } from "@/utils/chat-helpers";
import { localStorage } from "./storage";

type ChatsListener = (chats: ChatSummary[]) => void;
const chatsListeners = new Set<ChatsListener>();

function emitChats(chats: ChatSummary[]) {
  for (const listener of chatsListeners) {
    listener(chats);
  }
}

export const chatService = {
  subscribe(listener: ChatsListener): () => void {
    chatsListeners.add(listener);
    return () => {
      chatsListeners.delete(listener);
    };
  },

  async purgeLegacyTemplateSeedChats(): Promise<void> {
    const cached = await localStorage.getCachedConversations();
    const { cleaned, removedAny } = stripLegacySeedChats(cached);
    if (removedAny) {
      await localStorage.saveCachedConversations(cleaned);
      emitChats(cleaned);
    }
  },

  async listChats(): Promise<ChatSummary[]> {
    const cached = await localStorage.getCachedConversations();
    const { cleaned, removedAny } = stripLegacySeedChats(cached);
    if (removedAny) {
      await localStorage.saveCachedConversations(cleaned);
      emitChats(cleaned);
    }
    return cleaned;
  },

  async saveChats(chats: ChatSummary[]): Promise<void> {
    const { cleaned } = stripLegacySeedChats(chats);
    await localStorage.saveCachedConversations(cleaned);
    emitChats(cleaned);
  },

  async getCachedMessages(conversationId: string): Promise<ChatMessageItem[]> {
    return localStorage.getCachedMessages(conversationId);
  },

  async saveCachedMessages(conversationId: string, messages: ChatMessageItem[]): Promise<void> {
    await localStorage.saveCachedMessages(conversationId, messages);
  },
};
