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
  type LocalConversationRow,
  type LocalMessageRow,
  type LocalReferenceRow,
  type OfflineSearchRows,
} from "@/utils/local-search";
import type { LocalOfflineDocument } from "@/utils/offline-download";
import type { PendingQuestionRow } from "@/utils/pending-questions";
import { createWriteQueue } from "@/utils/write-queue";
import {
  OFFLINE_DATA_TABLES,
  SYNCED_DATA_TABLES,
  USER_SCOPED_PREFERENCE_PREFIXES,
  localFilesDirectorySegment,
} from "@/utils/offline-cleanup";
import { Directory, Paths } from "expo-file-system";
import * as SQLite from "expo-sqlite";
import { MIGRATION_2_STATEMENTS, MIGRATION_3_STATEMENTS, MIGRATION_4_STATEMENTS } from "./migrations";
import type { LocalStorageAdapter, OfflineSpaceRecord, StorageStats } from "./types";

const DB_NAME = "orvia.db";
const LATEST_SCHEMA_VERSION = 4;

/** Folder of the downloaded files (#287), in the app document directory: <document dir>/offline/<user>/<space>/. */
export const OFFLINE_FILES_DIRECTORY = "offline";

let readyPromise: Promise<SQLite.SQLiteDatabase> | null = null;
const enqueueWrite = createWriteQueue();

function runInTransaction(
  db: SQLite.SQLiteDatabase,
  task: () => Promise<void>,
): Promise<void> {
  // SQLite shares one connection handle across concurrent cacheInBackground calls;
  // queueing transactions avoids "cannot start a transaction within a transaction".
  return enqueueWrite(() => db.withTransactionAsync(task));
}

async function runMigrations(db: SQLite.SQLiteDatabase): Promise<void> {
  await db.execAsync(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);

  const row = await db.getFirstAsync<{ version: number }>(
    "SELECT MAX(version) as version FROM schema_migrations",
  );
  const currentVersion = row?.version ?? 0;

  if (currentVersion < 1) {
    await db.execAsync(`
      CREATE TABLE IF NOT EXISTS app_preferences (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS spaces (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT,
        language TEXT,
        school_id TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        days_ago INTEGER NOT NULL DEFAULT 0,
        starred INTEGER NOT NULL DEFAULT 0,
        space_id TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_messages_conversation_id
        ON messages(conversation_id, created_at);

      CREATE TABLE IF NOT EXISTS documents (
        id TEXT PRIMARY KEY,
        space_id TEXT NOT NULL,
        title TEXT NOT NULL,
        status TEXT,
        current_version INTEGER,
        is_offline INTEGER NOT NULL DEFAULT 0,
        local_uri TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sync_queue (
        id TEXT PRIMARY KEY,
        entity_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL
      );
    `);

    await db.runAsync(
      "INSERT OR REPLACE INTO schema_migrations (version, applied_at) VALUES (?, ?)",
      1,
      new Date().toISOString(),
    );
  }

  if (currentVersion < 2) {
    // One transaction: if any statement fails nothing is applied and the next launch retries.
    await db.withTransactionAsync(async () => {
      for (const statement of MIGRATION_2_STATEMENTS) {
        await db.runAsync(statement);
      }
      await db.runAsync(
        "INSERT OR REPLACE INTO schema_migrations (version, applied_at) VALUES (?, ?)",
        2,
        new Date().toISOString(),
      );
    });
  }

  if (currentVersion < 3) {
    await db.withTransactionAsync(async () => {
      for (const statement of MIGRATION_3_STATEMENTS) {
        await db.runAsync(statement);
      }
      await db.runAsync(
        "INSERT OR REPLACE INTO schema_migrations (version, applied_at) VALUES (?, ?)",
        3,
        new Date().toISOString(),
      );
    });
  }

  if (currentVersion < 4) {
    await db.withTransactionAsync(async () => {
      for (const statement of MIGRATION_4_STATEMENTS) {
        await db.runAsync(statement);
      }
      await db.runAsync(
        "INSERT OR REPLACE INTO schema_migrations (version, applied_at) VALUES (?, ?)",
        4,
        new Date().toISOString(),
      );
    });
  }
}

// Memoize the initialization promise so concurrent startup hooks share one migration run.
function ensureReady(): Promise<SQLite.SQLiteDatabase> {
  if (!readyPromise) {
    readyPromise = (async () => {
      const db = await SQLite.openDatabaseAsync(DB_NAME);
      await runMigrations(db);
      return db;
    })().catch((err) => {
      readyPromise = null;
      throw err;
    });
  }
  return readyPromise;
}

interface OfflineDocumentRow {
  id: string;
  space_id: string;
  title: string;
  current_version: number | null;
  version_id: string | null;
  size_bytes: number | null;
  mime_type: string | null;
  local_uri: string | null;
}

function rowToOfflineDocument(row: OfflineDocumentRow): LocalOfflineDocument {
  return {
    documentId: row.id,
    spaceId: row.space_id,
    title: row.title,
    versionId: row.version_id ?? "",
    versionNo: row.current_version,
    mimeType: row.mime_type ?? "application/octet-stream",
    sizeBytes: row.size_bytes,
    localUri: row.local_uri ?? "",
  };
}

function parseSpaceIds(json: string): string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

/** Every table holding user data; app_preferences and schema_migrations are intentionally kept. */
export const OFFLINE_TABLES = OFFLINE_DATA_TABLES;

async function deleteConversationRows(
  db: SQLite.SQLiteDatabase,
  userId: string,
  conversationId: string,
  includeConversation: boolean,
): Promise<void> {
  await db.runAsync(
    "DELETE FROM message_references WHERE conversation_id = ? AND user_id = ?",
    conversationId,
    userId,
  );
  await db.runAsync(
    "DELETE FROM messages WHERE conversation_id = ? AND user_id = ?",
    conversationId,
    userId,
  );
  if (includeConversation) {
    await db.runAsync(
      "DELETE FROM saved_answers WHERE conversation_id = ? AND user_id = ?",
      conversationId,
      userId,
    );
    await db.runAsync("DELETE FROM conversations WHERE id = ? AND user_id = ?", conversationId, userId);
  }
}

export const localStorage: LocalStorageAdapter = {
  async init(): Promise<void> {
    await ensureReady();
  },

  async getPreference(key: string): Promise<string | null> {
    const db = await ensureReady();
    const row = await db.getFirstAsync<{ value: string }>(
      "SELECT value FROM app_preferences WHERE key = ?",
      key,
    );
    return row?.value ?? null;
  },

  async setPreference(key: string, value: string | null): Promise<void> {
    await enqueueWrite(async () => {
      const db = await ensureReady();
      if (value === null) {
        await db.runAsync("DELETE FROM app_preferences WHERE key = ?", key);
      } else {
        await db.runAsync(
          "INSERT OR REPLACE INTO app_preferences (key, value) VALUES (?, ?)",
          key,
          value,
        );
      }
    });
  },

  async getCachedSpaces(userId: string): Promise<Space[]> {
    const db = await ensureReady();
    const rows = await db.getAllAsync<SpaceRow>(
      "SELECT * FROM spaces WHERE user_id = ? ORDER BY name ASC",
      userId,
    );
    return rows.map(rowToSpace);
  },

  async saveCachedSpaces(userId: string, spaces: Space[]): Promise<void> {
    const db = await ensureReady();
    const now = new Date().toISOString();
    await runInTransaction(db, async () => {
      await db.runAsync("DELETE FROM spaces WHERE user_id = ?", userId);
      for (const space of spaces) {
        const r = spaceToRow(space, userId, now);
        await db.runAsync(
          "INSERT OR REPLACE INTO spaces (id, user_id, name, description, language, school_id, sync_status, server_updated_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          r.id,
          r.user_id,
          r.name,
          r.description,
          r.language,
          r.school_id,
          r.sync_status,
          r.server_updated_at,
          r.updated_at,
        );
      }
    });
  },

  async deleteCachedSpace(userId: string, spaceId: string): Promise<void> {
    const db = await ensureReady();
    await runInTransaction(db, async () => {
      const deleted = await db.runAsync(
        "DELETE FROM spaces WHERE id = ? AND user_id = ?",
        spaceId,
        userId,
      );
      if (deleted.changes > 0) {
        const flagKey = spacesCacheCompleteKey(userId);
        const row = await db.getFirstAsync<{ value: string }>(
          "SELECT value FROM app_preferences WHERE key = ?",
          flagKey,
        );
        const stored = Number(row?.value);
        if (Number.isInteger(stored) && stored > 0) {
          await db.runAsync(
            "INSERT OR REPLACE INTO app_preferences (key, value) VALUES (?, ?)",
            flagKey,
            String(stored - 1),
          );
        }
      }
    });
  },

  async getCachedConversations(): Promise<ChatSummary[]> {
    const db = await ensureReady();
    const rows = await db.getAllAsync<{
      id: string;
      title: string;
      days_ago: number;
      starred: number;
      space_id: string | null;
      updated_at: string;
    }>(
      "SELECT id, title, days_ago, starred, space_id, updated_at FROM conversations WHERE user_id IS NULL ORDER BY days_ago ASC, id ASC",
    );

    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      daysAgo: r.days_ago,
      starred: r.starred === 1,
      spaceId: r.space_id,
      updatedAt: r.updated_at,
    }));
  },

  async saveCachedConversations(conversations: ChatSummary[]): Promise<void> {
    const db = await ensureReady();
    const now = new Date().toISOString();
    await runInTransaction(db, async () => {
      await db.runAsync("DELETE FROM conversations WHERE user_id IS NULL");
      for (const c of conversations) {
        await db.runAsync(
          "INSERT OR REPLACE INTO conversations (id, title, days_ago, starred, space_id, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
          c.id,
          c.title,
          c.daysAgo,
          c.starred ? 1 : 0,
          c.spaceId ?? null,
          c.updatedAt ?? now,
        );
      }
    });
  },

  async getCachedMessages(conversationId: string): Promise<ChatMessageItem[]> {
    const db = await ensureReady();
    const rows = await db.getAllAsync<{
      id: string;
      conversation_id: string;
      role: "user" | "assistant";
      content: string;
      created_at: string;
    }>(
      "SELECT id, conversation_id, role, content, created_at FROM messages WHERE conversation_id = ? AND user_id IS NULL ORDER BY created_at ASC",
      conversationId,
    );

    return rows.map((r) => ({
      id: r.id,
      conversationId: r.conversation_id,
      role: r.role,
      content: r.content,
      createdAt: r.created_at,
    }));
  },

  async saveCachedMessages(conversationId: string, messages: ChatMessageItem[]): Promise<void> {
    const db = await ensureReady();
    const now = new Date().toISOString();
    await runInTransaction(db, async () => {
      await db.runAsync("DELETE FROM messages WHERE conversation_id = ? AND user_id IS NULL", conversationId);
      for (const m of messages) {
        await db.runAsync(
          "INSERT OR REPLACE INTO messages (id, conversation_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)",
          m.id,
          conversationId,
          m.role,
          m.content,
          m.createdAt ?? now,
        );
      }
    });
  },

  async saveConversationList(userId: string, conversations: Conversation[]): Promise<void> {
    const db = await ensureReady();
    const now = new Date().toISOString();
    await runInTransaction(db, async () => {
      for (const conversation of conversations) {
        const r = conversationToRow(conversation, userId, now);
        // Upsert keeps legacy-only columns and never touches the messages already stored.
        await db.runAsync(
          `INSERT INTO conversations (id, user_id, space_id, space_name, title, message_count, created_at, sync_status, server_updated_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET user_id = excluded.user_id, space_id = excluded.space_id,
             space_name = excluded.space_name, title = excluded.title, message_count = excluded.message_count,
             created_at = excluded.created_at, sync_status = excluded.sync_status,
             server_updated_at = excluded.server_updated_at, updated_at = excluded.updated_at`,
          r.id,
          r.user_id,
          r.space_id,
          r.space_name,
          r.title,
          r.message_count,
          r.created_at,
          r.sync_status,
          r.server_updated_at,
          r.updated_at,
        );
      }
    });
  },

  async getOfflineConversations(userId: string): Promise<Conversation[]> {
    const db = await ensureReady();
    const rows = await db.getAllAsync<ConversationRow>(
      "SELECT * FROM conversations WHERE user_id = ? ORDER BY updated_at DESC, id ASC",
      userId,
    );
    return rows.map(rowToConversation);
  },

  async saveConversationDetail(userId: string, detail: ConversationDetail): Promise<void> {
    const db = await ensureReady();
    const flat = flattenConversationDetail(detail, userId, new Date().toISOString());
    await runInTransaction(db, async () => {
      await deleteConversationRows(db, userId, detail.id, false);
      const c = flat.conversation;
      await db.runAsync(
        `INSERT OR REPLACE INTO conversations (id, user_id, space_id, space_name, title, message_count, created_at, sync_status, server_updated_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        c.id,
        c.user_id,
        c.space_id,
        c.space_name,
        c.title,
        c.message_count,
        c.created_at,
        c.sync_status,
        c.server_updated_at,
        c.updated_at,
      );
      for (const m of flat.messages) {
        await db.runAsync(
          `INSERT OR REPLACE INTO messages (id, user_id, conversation_id, role, content, model_used, status, not_enough_evidence, sync_status, server_updated_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          m.id,
          m.user_id,
          m.conversation_id,
          m.role,
          m.content,
          m.model_used,
          m.status,
          m.not_enough_evidence,
          m.sync_status,
          m.server_updated_at,
          m.created_at,
        );
      }
      for (const r of flat.references) {
        await db.runAsync(
          `INSERT OR REPLACE INTO message_references (id, user_id, message_id, conversation_id, marker, document_id, version_id, document_name, version_number, page_or_image_id, excerpt, zone_json, available, unavailable_reason)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          r.id,
          r.user_id,
          r.message_id,
          r.conversation_id,
          r.marker,
          r.document_id,
          r.version_id,
          r.document_name,
          r.version_number,
          r.page_or_image_id,
          r.excerpt,
          r.zone_json,
          r.available,
          r.unavailable_reason,
        );
      }
    });
  },

  async getOfflineConversationDetail(
    userId: string,
    conversationId: string,
  ): Promise<ConversationDetail | null> {
    const db = await ensureReady();
    const conversation = await db.getFirstAsync<ConversationRow>(
      "SELECT * FROM conversations WHERE id = ? AND user_id = ?",
      conversationId,
      userId,
    );
    if (!conversation) return null;
    const messages = await db.getAllAsync<MessageRow>(
      "SELECT * FROM messages WHERE conversation_id = ? AND user_id = ? ORDER BY created_at ASC",
      conversationId,
      userId,
    );
    const references = await db.getAllAsync<ReferenceRow>(
      "SELECT * FROM message_references WHERE conversation_id = ? AND user_id = ? ORDER BY marker ASC",
      conversationId,
      userId,
    );
    return buildConversationDetail(conversation, messages, references);
  },

  async deleteOfflineConversation(userId: string, conversationId: string): Promise<void> {
    const db = await ensureReady();
    await runInTransaction(db, async () => {
      await deleteConversationRows(db, userId, conversationId, true);
    });
  },

  async deleteOfflineMessage(userId: string, messageId: string): Promise<void> {
    const db = await ensureReady();
    await runInTransaction(db, async () => {
      await db.runAsync(
        "DELETE FROM message_references WHERE message_id = ? AND user_id = ?",
        messageId,
        userId,
      );
      await db.runAsync("DELETE FROM messages WHERE id = ? AND user_id = ?", messageId, userId);
      await db.runAsync("DELETE FROM saved_answers WHERE message_id = ? AND user_id = ?", messageId, userId);
    });
  },

  async saveSavedAnswers(userId: string, answers: SavedAnswer[]): Promise<void> {
    const db = await ensureReady();
    const now = new Date().toISOString();
    await runInTransaction(db, async () => {
      await db.runAsync("DELETE FROM saved_answers WHERE user_id = ?", userId);
      for (const answer of answers) {
        const r = savedAnswerToRow(answer, userId, now);
        await db.runAsync(
          `INSERT OR REPLACE INTO saved_answers (id, user_id, message_id, conversation_id, conversation_title, message_json, sync_status, server_updated_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          r.id,
          r.user_id,
          r.message_id,
          r.conversation_id,
          r.conversation_title,
          r.message_json,
          r.sync_status,
          r.server_updated_at,
          r.created_at,
        );
      }
    });
  },

  async upsertSavedAnswer(userId: string, answer: SavedAnswer): Promise<void> {
    const db = await ensureReady();
    const r = savedAnswerToRow(answer, userId, new Date().toISOString());
    await runInTransaction(db, async () => {
      await db.runAsync(
        `INSERT OR REPLACE INTO saved_answers (id, user_id, message_id, conversation_id, conversation_title, message_json, sync_status, server_updated_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        r.id,
        r.user_id,
        r.message_id,
        r.conversation_id,
        r.conversation_title,
        r.message_json,
        r.sync_status,
        r.server_updated_at,
        r.created_at,
      );
    });
  },

  async deleteOfflineSavedAnswer(userId: string, savedAnswerId: string): Promise<void> {
    const db = await ensureReady();
    await runInTransaction(db, async () => {
      await db.runAsync(
        "DELETE FROM saved_answers WHERE id = ? AND user_id = ?",
        savedAnswerId,
        userId,
      );
    });
  },

  async getOfflineSavedAnswers(userId: string): Promise<SavedAnswer[]> {
    const db = await ensureReady();
    const rows = await db.getAllAsync<SavedAnswerRow>(
      "SELECT * FROM saved_answers WHERE user_id = ? ORDER BY created_at DESC",
      userId,
    );
    return rows.map(rowToSavedAnswer);
  },

  async getOfflineSpaces(userId: string): Promise<OfflineSpaceRecord[]> {
    const db = await ensureReady();
    const rows = await db.getAllAsync<{
      space_id: string;
      space_name: string;
      state: string;
      total_bytes: number;
      downloaded_bytes: number;
      document_count: number;
      error_kind: string | null;
      updated_at: string;
    }>("SELECT * FROM offline_spaces WHERE user_id = ? ORDER BY space_name ASC", userId);
    return rows.map((r) => ({
      spaceId: r.space_id,
      spaceName: r.space_name,
      state: r.state as OfflineSpaceRecord["state"],
      totalBytes: r.total_bytes,
      downloadedBytes: r.downloaded_bytes,
      documentCount: r.document_count,
      errorKind: r.error_kind,
      updatedAt: r.updated_at,
    }));
  },

  async saveOfflineSpace(userId: string, record: OfflineSpaceRecord): Promise<void> {
    await enqueueWrite(async () => {
      const db = await ensureReady();
      await db.runAsync(
        `INSERT OR REPLACE INTO offline_spaces (user_id, space_id, space_name, state, total_bytes, downloaded_bytes, document_count, error_kind, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        userId,
        record.spaceId,
        record.spaceName,
        record.state,
        record.totalBytes,
        record.downloadedBytes,
        record.documentCount,
        record.errorKind,
        record.updatedAt,
      );
    });
  },

  async deleteOfflineSpace(userId: string, spaceId: string): Promise<void> {
    await enqueueWrite(async () => {
      const db = await ensureReady();
      await db.runAsync("DELETE FROM offline_spaces WHERE user_id = ? AND space_id = ?", userId, spaceId);
    });
  },

  async getOfflineDocuments(userId: string, spaceId?: string): Promise<LocalOfflineDocument[]> {
    const db = await ensureReady();
    const rows = spaceId
      ? await db.getAllAsync<OfflineDocumentRow>(
          "SELECT * FROM documents WHERE user_id = ? AND is_offline = 1 AND space_id = ? ORDER BY title ASC",
          userId,
          spaceId,
        )
      : await db.getAllAsync<OfflineDocumentRow>(
          "SELECT * FROM documents WHERE user_id = ? AND is_offline = 1 ORDER BY title ASC",
          userId,
        );
    return rows.map(rowToOfflineDocument);
  },

  async getOfflineDocument(userId: string, documentId: string): Promise<LocalOfflineDocument | null> {
    const db = await ensureReady();
    const row = await db.getFirstAsync<OfflineDocumentRow>(
      "SELECT * FROM documents WHERE id = ? AND user_id = ? AND is_offline = 1",
      documentId,
      userId,
    );
    return row ? rowToOfflineDocument(row) : null;
  },

  async saveOfflineDocument(userId: string, doc: LocalOfflineDocument): Promise<void> {
    await enqueueWrite(async () => {
      const db = await ensureReady();
      const now = new Date().toISOString();
      await db.runAsync(
        `INSERT OR REPLACE INTO documents (id, user_id, space_id, title, status, current_version, version_id, size_bytes, mime_type, is_offline, local_uri, sync_status, server_updated_at, updated_at)
         VALUES (?, ?, ?, ?, 'available', ?, ?, ?, ?, 1, ?, 'synced', ?, ?)`,
        doc.documentId,
        userId,
        doc.spaceId,
        doc.title,
        doc.versionNo,
        doc.versionId,
        doc.sizeBytes,
        doc.mimeType,
        doc.localUri,
        now,
        now,
      );
    });
  },

  async deleteOfflineDocument(userId: string, documentId: string): Promise<void> {
    await enqueueWrite(async () => {
      const db = await ensureReady();
      await db.runAsync("DELETE FROM documents WHERE id = ? AND user_id = ?", documentId, userId);
    });
  },

  async markDocumentReferencesUnavailable(userId: string, documentId: string): Promise<void> {
    await enqueueWrite(async () => {
      const db = await ensureReady();
      await db.runAsync(
        "UPDATE message_references SET available = 0, unavailable_reason = 'removed' WHERE user_id = ? AND LOWER(document_id) = LOWER(?)",
        userId,
        documentId,
      );
    });
  },

  async getOfflineSearchRows(userId: string): Promise<OfflineSearchRows> {
    const db = await ensureReady();
    const conversations = await db.getAllAsync<LocalConversationRow>(
      "SELECT id, user_id, space_id, title, updated_at FROM conversations WHERE user_id = ?",
      userId,
    );
    const messages = await db.getAllAsync<LocalMessageRow>(
      "SELECT id, user_id, conversation_id, role, content, status, created_at FROM messages WHERE user_id = ?",
      userId,
    );
    const references = await db.getAllAsync<LocalReferenceRow>(
      "SELECT id, user_id, conversation_id, document_id, version_id, document_name, page_or_image_id, excerpt, zone_json, available, unavailable_reason FROM message_references WHERE user_id = ?",
      userId,
    );
    const documents = await this.getOfflineDocuments(userId);
    const offlineSpaces = await this.getOfflineSpaces(userId);
    const cachedSpaces = await this.getCachedSpaces(userId);
    const flag = await this.getPreference(spacesCacheCompleteKey(userId));
    return {
      conversations,
      messages,
      references,
      documents: documents.map(toLocalDocumentRow),
      offlineSpaces: offlineSpaces.map(({ spaceId, spaceName, state }) => ({ spaceId, spaceName, state })),
      cachedSpaces: cachedSpaces.map(({ id, name }) => ({ id, name })),
      spacesCacheComplete: isSpacesCacheComplete(flag, cachedSpaces.length),
    };
  },

  async getPendingQuestions(userId: string): Promise<PendingQuestionRow[]> {
    const db = await ensureReady();
    const rows = await db.getAllAsync<{
      id: string;
      user_id: string;
      conversation_id: string | null;
      space_id: string | null;
      space_name: string | null;
      space_ids_json: string;
      question: string;
      state: string;
      attempts: number;
      last_error: string | null;
      server_message_id: string | null;
      created_at: string;
      updated_at: string;
    }>("SELECT * FROM pending_questions WHERE user_id = ? ORDER BY created_at ASC, id ASC", userId);
    return rows.map((r) => ({
      id: r.id,
      userId: r.user_id,
      conversationId: r.conversation_id,
      spaceId: r.space_id,
      spaceName: r.space_name,
      spaceIds: parseSpaceIds(r.space_ids_json),
      question: r.question,
      state: r.state as PendingQuestionRow["state"],
      attempts: r.attempts,
      lastError: r.last_error,
      serverMessageId: r.server_message_id,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  },

  async savePendingQuestion(userId: string, row: PendingQuestionRow): Promise<void> {
    await enqueueWrite(async () => {
      const db = await ensureReady();
      await db.runAsync(
        `INSERT OR REPLACE INTO pending_questions (id, user_id, conversation_id, space_id, space_name, space_ids_json, question, state, attempts, last_error, server_message_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        row.id,
        userId,
        row.conversationId,
        row.spaceId,
        row.spaceName,
        JSON.stringify(row.spaceIds),
        row.question,
        row.state,
        row.attempts,
        row.lastError,
        row.serverMessageId,
        row.createdAt,
        row.updatedAt,
      );
    });
  },

  async deletePendingQuestion(userId: string, id: string): Promise<void> {
    await enqueueWrite(async () => {
      const db = await ensureReady();
      await db.runAsync("DELETE FROM pending_questions WHERE id = ? AND user_id = ?", id, userId);
    });
  },

  async clearOfflineData(): Promise<void> {
    const db = await ensureReady();
    await runInTransaction(db, async () => {
      for (const table of OFFLINE_TABLES) {
        await db.runAsync(`DELETE FROM ${table}`);
      }
      for (const prefix of USER_SCOPED_PREFERENCE_PREFIXES) {
        await db.runAsync("DELETE FROM app_preferences WHERE key LIKE ?", `${prefix}%`);
      }
    });
    // Downloaded files go too (#287). The folder is recreated by the next download.
    try {
      const folder = new Directory(Paths.document, OFFLINE_FILES_DIRECTORY);
      if (folder.exists) folder.delete();
    } catch {
      // Best effort: the rows pointing at the files are already gone.
    }
  },

  async clearSyncedData(userId: string): Promise<void> {
    const db = await ensureReady();
    await runInTransaction(db, async () => {
      for (const table of SYNCED_DATA_TABLES) {
        await db.runAsync(`DELETE FROM ${table} WHERE user_id = ?`, userId);
      }
      await db.runAsync(
        "DELETE FROM app_preferences WHERE key = ?",
        spacesCacheCompleteKey(userId),
      );
    });
    // Only the user's downloaded files go; pending questions and preferences stay (#291).
    try {
      const folder = new Directory(
        Paths.document,
        OFFLINE_FILES_DIRECTORY,
        localFilesDirectorySegment(userId),
      );
      if (folder.exists) folder.delete();
    } catch {
      // Best effort: the rows pointing at the files are already gone.
    }
  },

  async getStats(): Promise<StorageStats> {
    const db = await ensureReady();
    const count = async (table: string): Promise<number> => {
      const row = await db.getFirstAsync<{ count: number }>(`SELECT COUNT(*) as count FROM ${table}`);
      return row?.count ?? 0;
    };
    const verRow = await db.getFirstAsync<{ version: number }>(
      "SELECT MAX(version) as version FROM schema_migrations",
    );

    return {
      engine: "sqlite",
      spacesCount: await count("spaces"),
      conversationsCount: await count("conversations"),
      messagesCount: await count("messages"),
      referencesCount: await count("message_references"),
      savedAnswersCount: await count("saved_answers"),
      schemaVersion: verRow?.version ?? LATEST_SCHEMA_VERSION,
    };
  },
};
