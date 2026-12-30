import type {
  ChatMessageItem,
  ChatSummary,
  Conversation,
  ConversationDetail,
  SavedAnswer,
} from "@/models/chat";
import type { Space } from "@/models/space";
import type { OfflineSearchRows } from "@/utils/local-search";
import type { LocalOfflineDocument, OfflineSpaceState } from "@/utils/offline-download";
import type { PendingQuestionRow } from "@/utils/pending-questions";

export interface StorageStats {
  engine: "sqlite" | "web-storage";
  spacesCount: number;
  conversationsCount: number;
  messagesCount: number;
  referencesCount: number;
  savedAnswersCount: number;
  schemaVersion: number;
}

/** The user's choice to keep a space offline, with the progress of its download (#287). */
export interface OfflineSpaceRecord {
  spaceId: string;
  spaceName: string;
  state: OfflineSpaceState;
  totalBytes: number;
  downloadedBytes: number;
  documentCount: number;
  /** Why the last attempt stopped (a `classifyOfflineDownloadError` kind), when state is `error`. */
  errorKind: string | null;
  updatedAt: string;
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
  /** Removes one cached space (no longer accessible to the user, #291). */
  deleteCachedSpace(userId: string, spaceId: string): Promise<void>;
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
  /** Remove one message and its references (deleted on the server, #291). Its conversation stays. */
  deleteOfflineMessage(userId: string, messageId: string): Promise<void>;
  saveSavedAnswers(userId: string, answers: SavedAnswer[]): Promise<void>;
  upsertSavedAnswer(userId: string, answer: SavedAnswer): Promise<void>;
  deleteOfflineSavedAnswer(userId: string, savedAnswerId: string): Promise<void>;
  getOfflineSavedAnswers(userId: string): Promise<SavedAnswer[]>;
  getOfflineSpaces(userId: string): Promise<OfflineSpaceRecord[]>;
  saveOfflineSpace(userId: string, record: OfflineSpaceRecord): Promise<void>;
  deleteOfflineSpace(userId: string, spaceId: string): Promise<void>;
  /** Downloaded documents of the user, of one space or all. */
  getOfflineDocuments(userId: string, spaceId?: string): Promise<LocalOfflineDocument[]>;
  getOfflineDocument(userId: string, documentId: string): Promise<LocalOfflineDocument | null>;
  saveOfflineDocument(userId: string, document: LocalOfflineDocument): Promise<void>;
  deleteOfflineDocument(userId: string, documentId: string): Promise<void>;
  /**
   * Flags the cited passages of a document as removed (#288): its file was taken off the device because the user can
   * no longer read it, so the on-device search must stop returning them before the next online refresh of the chats.
   */
  markDocumentReferencesUnavailable(userId: string, documentId: string): Promise<void>;
  /** Everything the on-device search reads for this user (#288); rows of other users are never returned. */
  getOfflineSearchRows(userId: string): Promise<OfflineSearchRows>;
  /** Questions asked offline (#289) of the user, in every state, oldest first. */
  getPendingQuestions(userId: string): Promise<PendingQuestionRow[]>;
  /** Inserts or replaces a question of the queue. Resolves once it is stored, so it survives a kill. */
  savePendingQuestion(userId: string, row: PendingQuestionRow): Promise<void>;
  deletePendingQuestion(userId: string, id: string): Promise<void>;
  /** Deletes every table of user data and every downloaded file. Called on logout. */
  clearOfflineData(): Promise<void>;
  /**
   * Deletes the server-derived rows and files of one user (sync reset, #291): spaces, documents, conversations,
   * messages, references and saved answers. The questions the user asked offline are kept.
   */
  clearSyncedData(userId: string): Promise<void>;
  getStats(): Promise<StorageStats>;
}
