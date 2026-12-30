import type {
  ChatMessageItem,
  ChatSummary,
  Conversation,
  ConversationDetail,
  SavedAnswer,
} from "@/models/chat";
import type { Space } from "@/models/space";
import {
  buildConversationDetail,
  conversationToRow,
  flattenConversationDetail,
  rowToConversation,
  rowToSavedAnswer,
  rowToSpace,
  savedAnswerToRow,
  spaceToRow,
  type ConversationRow,
  type MessageRow,
  type ReferenceRow,
  type SavedAnswerRow,
  type SpaceRow,
} from "@/utils/offline-mappers";
import {
  isSpacesCacheComplete,
  spacesCacheCompleteKey,
  toLocalDocumentRow,
  type OfflineSearchRows,
} from "@/utils/local-search";
import type { LocalOfflineDocument } from "@/utils/offline-download";
import type { PendingQuestionRow } from "@/utils/pending-questions";
import { isUserScopedPreferenceKey } from "@/utils/offline-cleanup";
import type { LocalStorageAdapter, OfflineSpaceRecord, StorageStats } from "./types";

const MEMORY_STORE = new Map<string, string>();

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw =
      typeof window !== "undefined" && window.localStorage
        ? window.localStorage.getItem(key)
        : MEMORY_STORE.get(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key: string, value: unknown): void {
  const serialized = JSON.stringify(value);
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(key, serialized);
    } else {
      MEMORY_STORE.set(key, serialized);
    }
  } catch {
    MEMORY_STORE.set(key, serialized);
  }
}

const KEYS = {
  PREFS: "orvia_prefs",
  SPACES: "orvia_spaces",
  CONVERSATIONS: "orvia_conversations",
  MESSAGES_PREFIX: "orvia_messages_",
  // Offline cache (#286): same row shapes as the SQLite tables, filtered by user_id on every read.
  OFFLINE_SPACES: "orvia_offline_spaces",
  OFFLINE_CONVERSATIONS: "orvia_offline_conversations",
  OFFLINE_MESSAGES: "orvia_offline_messages",
  OFFLINE_REFERENCES: "orvia_offline_references",
  OFFLINE_SAVED_ANSWERS: "orvia_offline_saved_answers",
  // Spaces kept offline and downloaded documents (#287). Browsers cannot store the files, so on web these stay
  // empty in practice; the methods exist so both adapters share one interface.
  OFFLINE_SPACE_CHOICES: "orvia_offline_space_choices",
  OFFLINE_DOCUMENTS: "orvia_offline_documents",
  // Questions asked offline, waiting to be sent (#289).
  PENDING_QUESTIONS: "orvia_pending_questions",
};

type UserScoped<T> = T & { userId: string };

const OFFLINE_KEYS = [
  KEYS.OFFLINE_SPACES,
  KEYS.OFFLINE_CONVERSATIONS,
  KEYS.OFFLINE_MESSAGES,
  KEYS.OFFLINE_REFERENCES,
  KEYS.OFFLINE_SAVED_ANSWERS,
  KEYS.OFFLINE_SPACE_CHOICES,
  KEYS.OFFLINE_DOCUMENTS,
  KEYS.PENDING_QUESTIONS,
];

/** Server-derived keys cleared on a sync reset (#291); pending questions are kept. */
const SYNCED_KEYS = [
  KEYS.OFFLINE_SPACES,
  KEYS.OFFLINE_CONVERSATIONS,
  KEYS.OFFLINE_MESSAGES,
  KEYS.OFFLINE_REFERENCES,
  KEYS.OFFLINE_SAVED_ANSWERS,
  KEYS.OFFLINE_SPACE_CHOICES,
  KEYS.OFFLINE_DOCUMENTS,
];

function removeKey(key: string): void {
  try {
    if (typeof window !== "undefined" && window.localStorage) window.localStorage.removeItem(key);
  } catch {
    // ignore: the in-memory copy is cleared below
  }
  MEMORY_STORE.delete(key);
}

export const localStorage: LocalStorageAdapter = {
  async init(): Promise<void> {
    // Web storage requires no async initialization.
  },

  async getPreference(key: string): Promise<string | null> {
    const prefs = readJson<Record<string, string>>(KEYS.PREFS, {});
    return prefs[key] ?? null;
  },

  async setPreference(key: string, value: string | null): Promise<void> {
    const prefs = readJson<Record<string, string>>(KEYS.PREFS, {});
    if (value === null) {
      delete prefs[key];
    } else {
      prefs[key] = value;
    }
    writeJson(KEYS.PREFS, prefs);
  },

  async getCachedSpaces(userId: string): Promise<Space[]> {
    return readJson<SpaceRow[]>(KEYS.OFFLINE_SPACES, [])
      .filter((r) => r.user_id === userId)
      .sort((x, y) => x.name.localeCompare(y.name))
      .map(rowToSpace);
  },

  async saveCachedSpaces(userId: string, spaces: Space[]): Promise<void> {
    const now = new Date().toISOString();
    const others = readJson<SpaceRow[]>(KEYS.OFFLINE_SPACES, []).filter((r) => r.user_id !== userId);
    writeJson(KEYS.OFFLINE_SPACES, [...others, ...spaces.map((sp) => spaceToRow(sp, userId, now))]);
  },

  async deleteCachedSpace(userId: string, spaceId: string): Promise<void> {
    const before = readJson<SpaceRow[]>(KEYS.OFFLINE_SPACES, []);
    const after = before.filter((r) => !(r.user_id === userId && r.id === spaceId));
    writeJson(KEYS.OFFLINE_SPACES, after);
    if (after.length < before.length) {
      const flagKey = spacesCacheCompleteKey(userId);
      const prefs = readJson<Record<string, string>>(KEYS.PREFS, {});
      const stored = Number(prefs[flagKey]);
      if (Number.isInteger(stored) && stored > 0) {
        prefs[flagKey] = String(stored - 1);
        writeJson(KEYS.PREFS, prefs);
      }
    }
  },

  async getCachedConversations(): Promise<ChatSummary[]> {
    return readJson<ChatSummary[]>(KEYS.CONVERSATIONS, []);
  },

  async saveCachedConversations(conversations: ChatSummary[]): Promise<void> {
    writeJson(KEYS.CONVERSATIONS, conversations);
  },

  async getCachedMessages(conversationId: string): Promise<ChatMessageItem[]> {
    return readJson<ChatMessageItem[]>(`${KEYS.MESSAGES_PREFIX}${conversationId}`, []);
  },

  async saveCachedMessages(conversationId: string, messages: ChatMessageItem[]): Promise<void> {
    writeJson(`${KEYS.MESSAGES_PREFIX}${conversationId}`, messages);
  },

  async saveConversationList(userId: string, conversations: Conversation[]): Promise<void> {
    const now = new Date().toISOString();
    const rows = readJson<ConversationRow[]>(KEYS.OFFLINE_CONVERSATIONS, []);
    for (const conversation of conversations) {
      const row = conversationToRow(conversation, userId, now);
      const index = rows.findIndex((r) => r.id === row.id && r.user_id === userId);
      if (index >= 0) rows[index] = row;
      else rows.push(row);
    }
    writeJson(KEYS.OFFLINE_CONVERSATIONS, rows);
  },

  async getOfflineConversations(userId: string): Promise<Conversation[]> {
    return readJson<ConversationRow[]>(KEYS.OFFLINE_CONVERSATIONS, [])
      .filter((r) => r.user_id === userId)
      .sort((x, y) => y.updated_at.localeCompare(x.updated_at))
      .map(rowToConversation);
  },

  async saveConversationDetail(userId: string, detail: ConversationDetail): Promise<void> {
    const flat = flattenConversationDetail(detail, userId, new Date().toISOString());
    const keep = <T extends { user_id: string; conversation_id: string }>(rows: T[]) =>
      rows.filter((r) => !(r.user_id === userId && r.conversation_id === detail.id));
    const conversations = readJson<ConversationRow[]>(KEYS.OFFLINE_CONVERSATIONS, []).filter(
      (r) => !(r.user_id === userId && r.id === detail.id),
    );
    writeJson(KEYS.OFFLINE_CONVERSATIONS, [...conversations, flat.conversation]);
    writeJson(KEYS.OFFLINE_MESSAGES, [
      ...keep(readJson<MessageRow[]>(KEYS.OFFLINE_MESSAGES, [])),
      ...flat.messages,
    ]);
    writeJson(KEYS.OFFLINE_REFERENCES, [
      ...keep(readJson<ReferenceRow[]>(KEYS.OFFLINE_REFERENCES, [])),
      ...flat.references,
    ]);
  },

  async getOfflineConversationDetail(
    userId: string,
    conversationId: string,
  ): Promise<ConversationDetail | null> {
    const conversation = readJson<ConversationRow[]>(KEYS.OFFLINE_CONVERSATIONS, []).find(
      (r) => r.id === conversationId && r.user_id === userId,
    );
    if (!conversation) return null;
    const mine = <T extends { user_id: string; conversation_id: string }>(rows: T[]) =>
      rows.filter((r) => r.user_id === userId && r.conversation_id === conversationId);
    return buildConversationDetail(
      conversation,
      mine(readJson<MessageRow[]>(KEYS.OFFLINE_MESSAGES, [])),
      mine(readJson<ReferenceRow[]>(KEYS.OFFLINE_REFERENCES, [])),
    );
  },

  async deleteOfflineConversation(userId: string, conversationId: string): Promise<void> {
    const drop = <T extends { user_id: string; conversation_id: string }>(rows: T[]) =>
      rows.filter((r) => !(r.user_id === userId && r.conversation_id === conversationId));
    writeJson(
      KEYS.OFFLINE_CONVERSATIONS,
      readJson<ConversationRow[]>(KEYS.OFFLINE_CONVERSATIONS, []).filter(
        (r) => !(r.user_id === userId && r.id === conversationId),
      ),
    );
    writeJson(KEYS.OFFLINE_MESSAGES, drop(readJson<MessageRow[]>(KEYS.OFFLINE_MESSAGES, [])));
    writeJson(KEYS.OFFLINE_REFERENCES, drop(readJson<ReferenceRow[]>(KEYS.OFFLINE_REFERENCES, [])));
    writeJson(
      KEYS.OFFLINE_SAVED_ANSWERS,
      readJson<SavedAnswerRow[]>(KEYS.OFFLINE_SAVED_ANSWERS, []).filter(
        (r) => !(r.user_id === userId && r.conversation_id === conversationId),
      ),
    );
  },

  async deleteOfflineMessage(userId: string, messageId: string): Promise<void> {
    writeJson(
      KEYS.OFFLINE_MESSAGES,
      readJson<MessageRow[]>(KEYS.OFFLINE_MESSAGES, []).filter(
        (r) => !(r.user_id === userId && r.id === messageId),
      ),
    );
    writeJson(
      KEYS.OFFLINE_REFERENCES,
      readJson<ReferenceRow[]>(KEYS.OFFLINE_REFERENCES, []).filter(
        (r) => !(r.user_id === userId && r.message_id === messageId),
      ),
    );
    writeJson(
      KEYS.OFFLINE_SAVED_ANSWERS,
      readJson<SavedAnswerRow[]>(KEYS.OFFLINE_SAVED_ANSWERS, []).filter(
        (r) => !(r.user_id === userId && r.message_id === messageId),
      ),
    );
  },

  async saveSavedAnswers(userId: string, answers: SavedAnswer[]): Promise<void> {
    const now = new Date().toISOString();
    const others = readJson<SavedAnswerRow[]>(KEYS.OFFLINE_SAVED_ANSWERS, []).filter(
      (r) => r.user_id !== userId,
    );
    writeJson(KEYS.OFFLINE_SAVED_ANSWERS, [
      ...others,
      ...answers.map((a) => savedAnswerToRow(a, userId, now)),
    ]);
  },

  async upsertSavedAnswer(userId: string, answer: SavedAnswer): Promise<void> {
    const row = savedAnswerToRow(answer, userId, new Date().toISOString());
    const rows = readJson<SavedAnswerRow[]>(KEYS.OFFLINE_SAVED_ANSWERS, []);
    const index = rows.findIndex((r) => r.id === row.id && r.user_id === userId);
    if (index >= 0) rows[index] = row;
    else rows.push(row);
    writeJson(KEYS.OFFLINE_SAVED_ANSWERS, rows);
  },

  async deleteOfflineSavedAnswer(userId: string, savedAnswerId: string): Promise<void> {
    writeJson(
      KEYS.OFFLINE_SAVED_ANSWERS,
      readJson<SavedAnswerRow[]>(KEYS.OFFLINE_SAVED_ANSWERS, []).filter(
        (r) => !(r.user_id === userId && r.id === savedAnswerId),
      ),
    );
  },

  async getOfflineSavedAnswers(userId: string): Promise<SavedAnswer[]> {
    return readJson<SavedAnswerRow[]>(KEYS.OFFLINE_SAVED_ANSWERS, [])
      .filter((r) => r.user_id === userId)
      .sort((x, y) => y.created_at.localeCompare(x.created_at))
      .map(rowToSavedAnswer);
  },

  async getOfflineSpaces(userId: string): Promise<OfflineSpaceRecord[]> {
    return readJson<UserScoped<OfflineSpaceRecord>[]>(KEYS.OFFLINE_SPACE_CHOICES, [])
      .filter((r) => r.userId === userId)
      .sort((a, b) => a.spaceName.localeCompare(b.spaceName));
  },

  async saveOfflineSpace(userId: string, record: OfflineSpaceRecord): Promise<void> {
    const rows = readJson<UserScoped<OfflineSpaceRecord>[]>(KEYS.OFFLINE_SPACE_CHOICES, []).filter(
      (r) => !(r.userId === userId && r.spaceId === record.spaceId),
    );
    writeJson(KEYS.OFFLINE_SPACE_CHOICES, [...rows, { ...record, userId }]);
  },

  async deleteOfflineSpace(userId: string, spaceId: string): Promise<void> {
    writeJson(
      KEYS.OFFLINE_SPACE_CHOICES,
      readJson<UserScoped<OfflineSpaceRecord>[]>(KEYS.OFFLINE_SPACE_CHOICES, []).filter(
        (r) => !(r.userId === userId && r.spaceId === spaceId),
      ),
    );
  },

  async getOfflineDocuments(userId: string, spaceId?: string): Promise<LocalOfflineDocument[]> {
    return readJson<UserScoped<LocalOfflineDocument>[]>(KEYS.OFFLINE_DOCUMENTS, [])
      .filter((d) => d.userId === userId && (!spaceId || d.spaceId === spaceId))
      .sort((a, b) => a.title.localeCompare(b.title));
  },

  async getOfflineDocument(userId: string, documentId: string): Promise<LocalOfflineDocument | null> {
    return (
      readJson<UserScoped<LocalOfflineDocument>[]>(KEYS.OFFLINE_DOCUMENTS, []).find(
        (d) => d.userId === userId && d.documentId === documentId,
      ) ?? null
    );
  },

  async saveOfflineDocument(userId: string, doc: LocalOfflineDocument): Promise<void> {
    const rows = readJson<UserScoped<LocalOfflineDocument>[]>(KEYS.OFFLINE_DOCUMENTS, []).filter(
      (d) => !(d.userId === userId && d.documentId === doc.documentId),
    );
    writeJson(KEYS.OFFLINE_DOCUMENTS, [...rows, { ...doc, userId }]);
  },

  async deleteOfflineDocument(userId: string, documentId: string): Promise<void> {
    writeJson(
      KEYS.OFFLINE_DOCUMENTS,
      readJson<UserScoped<LocalOfflineDocument>[]>(KEYS.OFFLINE_DOCUMENTS, []).filter(
        (d) => !(d.userId === userId && d.documentId === documentId),
      ),
    );
  },

  async markDocumentReferencesUnavailable(userId: string, documentId: string): Promise<void> {
    const targetDocId = documentId.toLowerCase();
    writeJson(
      KEYS.OFFLINE_REFERENCES,
      readJson<ReferenceRow[]>(KEYS.OFFLINE_REFERENCES, []).map((r) =>
        r.user_id === userId && r.document_id.toLowerCase() === targetDocId
          ? { ...r, available: 0, unavailable_reason: "removed" }
          : r,
      ),
    );
  },

  async getOfflineSearchRows(userId: string): Promise<OfflineSearchRows> {
    const mine = <T extends { user_id: string }>(rows: T[]) => rows.filter((r) => r.user_id === userId);
    const documents = await this.getOfflineDocuments(userId);
    const offlineSpaces = await this.getOfflineSpaces(userId);
    const cachedSpaces = await this.getCachedSpaces(userId);
    const flag = await this.getPreference(spacesCacheCompleteKey(userId));
    return {
      conversations: mine(readJson<ConversationRow[]>(KEYS.OFFLINE_CONVERSATIONS, [])),
      messages: mine(readJson<MessageRow[]>(KEYS.OFFLINE_MESSAGES, [])),
      references: mine(readJson<ReferenceRow[]>(KEYS.OFFLINE_REFERENCES, [])),
      documents: documents.map(toLocalDocumentRow),
      offlineSpaces: offlineSpaces.map(({ spaceId, spaceName, state }) => ({ spaceId, spaceName, state })),
      cachedSpaces: cachedSpaces.map(({ id, name }) => ({ id, name })),
      spacesCacheComplete: isSpacesCacheComplete(flag, cachedSpaces.length),
    };
  },

  async getPendingQuestions(userId: string): Promise<PendingQuestionRow[]> {
    return readJson<PendingQuestionRow[]>(KEYS.PENDING_QUESTIONS, [])
      .filter((r) => r.userId === userId)
      .sort((a, b) => (a.createdAt === b.createdAt ? a.id.localeCompare(b.id) : a.createdAt.localeCompare(b.createdAt)));
  },

  async savePendingQuestion(userId: string, row: PendingQuestionRow): Promise<void> {
    const others = readJson<PendingQuestionRow[]>(KEYS.PENDING_QUESTIONS, []).filter((r) => r.id !== row.id);
    writeJson(KEYS.PENDING_QUESTIONS, [...others, { ...row, userId }]);
  },

  async deletePendingQuestion(userId: string, id: string): Promise<void> {
    writeJson(
      KEYS.PENDING_QUESTIONS,
      readJson<PendingQuestionRow[]>(KEYS.PENDING_QUESTIONS, []).filter((r) => !(r.id === id && r.userId === userId)),
    );
  },
  async clearOfflineData(): Promise<void> {
    const convs = await localStorage.getCachedConversations();
    writeJson(KEYS.CONVERSATIONS, []);
    for (const c of convs) {
      writeJson(`${KEYS.MESSAGES_PREFIX}${c.id}`, []);
    }
    for (const key of OFFLINE_KEYS) removeKey(key);
    const prefs = readJson<Record<string, string>>(KEYS.PREFS, {});
    for (const key of Object.keys(prefs)) {
      if (isUserScopedPreferenceKey(key)) delete prefs[key];
    }
    writeJson(KEYS.PREFS, prefs);
  },

  async clearSyncedData(userId: string): Promise<void> {
    for (const key of SYNCED_KEYS) {
      const rows = readJson<{ user_id?: string; userId?: string }[]>(key, []);
      writeJson(
        key,
        rows.filter((r) => r.user_id !== userId && r.userId !== userId),
      );
    }
    const prefs = readJson<Record<string, string>>(KEYS.PREFS, {});
    delete prefs[spacesCacheCompleteKey(userId)];
    writeJson(KEYS.PREFS, prefs);
  },

  async getStats(): Promise<StorageStats> {
    const count = (key: string) => readJson<unknown[]>(key, []).length;
    return {
      engine: "web-storage",
      spacesCount: count(KEYS.OFFLINE_SPACES),
      conversationsCount: count(KEYS.OFFLINE_CONVERSATIONS),
      messagesCount: count(KEYS.OFFLINE_MESSAGES),
      referencesCount: count(KEYS.OFFLINE_REFERENCES),
      savedAnswersCount: count(KEYS.OFFLINE_SAVED_ANSWERS),
      schemaVersion: 4,
    };
  },
};
