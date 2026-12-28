import type {
  ChatMessageItem,
  ChatSummary,
  Conversation,
  ConversationDetail,
  SavedAnswer,
} from "@/models/chat";
import type { Space } from "@/models/space";

export interface StorageStats {
  engine: "sqlite" | "web-storage";
  spacesCount: number;
  conversationsCount: number;
  messagesCount: number;
  referencesCount: number;
  savedAnswersCount: number;
  schemaVersion: number;
}

/**
 * Every offline method that takes `userId` only writes and reads rows owned by that user (#286), so another
 * account never sees them even if a logout wipe was missed.
 */
export interface LocalStorageAdapter {
  init(): Promise<void>;
  getPreference(key: string): Promise<string | null>;
  setPreference(key: string, value: string | null): Promise<void>;
  getCachedSpaces(userId: string): Promise<Space[]>;
  saveCachedSpaces(userId: string, spaces: Space[]): Promise<void>;
  getCachedConversations(): Promise<ChatSummary[]>;
  saveCachedConversations(conversations: ChatSummary[]): Promise<void>;
  getCachedMessages(conversationId: string): Promise<ChatMessageItem[]>;
  saveCachedMessages(conversationId: string, messages: ChatMessageItem[]): Promise<void>;
  /** Replace the user's cached conversation list (headers only). Messages of kept conversations stay. */
  saveConversationList(userId: string, conversations: Conversation[]): Promise<void>;
  getOfflineConversations(userId: string): Promise<Conversation[]>;
  /** Store one conversation with its messages and references (replaces what was stored for it). */
  saveConversationDetail(userId: string, detail: ConversationDetail): Promise<void>;
  getOfflineConversationDetail(userId: string, conversationId: string): Promise<ConversationDetail | null>;
  /** Remove a conversation with its messages and references (access lost or deleted on the server). */
  deleteOfflineConversation(userId: string, conversationId: string): Promise<void>;
  saveSavedAnswers(userId: string, answers: SavedAnswer[]): Promise<void>;
  upsertSavedAnswer(userId: string, answer: SavedAnswer): Promise<void>;
  deleteOfflineSavedAnswer(userId: string, savedAnswerId: string): Promise<void>;
  getOfflineSavedAnswers(userId: string): Promise<SavedAnswer[]>;
  clearOfflineData(): Promise<void>;
  getStats(): Promise<StorageStats>;
}
