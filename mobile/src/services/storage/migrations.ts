/**
 * Migration 2 (#286): offline cache columns and tables. Migration 1 stays untouched in database.ts.
 *
 * SQLite `ALTER TABLE ... ADD COLUMN` accepts one column per statement, so every column is its own statement.
 * database.ts runs all of them in a single transaction so a failure never leaves a half-migrated database.
 * Existing rows get `user_id = NULL`: legacy chat-service rows keep working and are never shown as a user's cache.
 */
const addColumns = (table: string, columns: string[]): string[] =>
  columns.map((column) => `ALTER TABLE ${table} ADD COLUMN ${column}`);

export const MIGRATION_2_STATEMENTS: string[] = [
  ...addColumns("spaces", [
    "user_id TEXT",
    "sync_status TEXT NOT NULL DEFAULT 'synced'",
    "server_updated_at TEXT",
  ]),
  ...addColumns("conversations", [
    "user_id TEXT",
    "space_name TEXT",
    "message_count INTEGER",
    "created_at TEXT",
    "sync_status TEXT NOT NULL DEFAULT 'synced'",
    "server_updated_at TEXT",
  ]),
  ...addColumns("messages", [
    "user_id TEXT",
    "model_used TEXT",
    "status TEXT",
    "not_enough_evidence INTEGER NOT NULL DEFAULT 0",
    "sync_status TEXT NOT NULL DEFAULT 'synced'",
    "server_updated_at TEXT",
  ]),
  ...addColumns("documents", [
    "user_id TEXT",
    "sync_status TEXT NOT NULL DEFAULT 'synced'",
    "server_updated_at TEXT",
  ]),
  `CREATE TABLE IF NOT EXISTS message_references (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    marker INTEGER NOT NULL,
    document_id TEXT NOT NULL,
    version_id TEXT NOT NULL,
    document_name TEXT NOT NULL,
    version_number INTEGER NOT NULL,
    page_or_image_id TEXT NOT NULL,
    excerpt TEXT NOT NULL,
    zone_json TEXT,
    available INTEGER NOT NULL DEFAULT 1,
    unavailable_reason TEXT
  )`,
  "CREATE INDEX IF NOT EXISTS idx_message_references_message ON message_references(message_id, marker)",
  "CREATE INDEX IF NOT EXISTS idx_message_references_conversation ON message_references(conversation_id)",
  `CREATE TABLE IF NOT EXISTS saved_answers (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    conversation_id TEXT,
    conversation_title TEXT,
    message_json TEXT,
    sync_status TEXT NOT NULL DEFAULT 'synced',
    server_updated_at TEXT,
    created_at TEXT NOT NULL
  )`,
  "CREATE INDEX IF NOT EXISTS idx_saved_answers_user ON saved_answers(user_id, created_at)",
  "CREATE INDEX IF NOT EXISTS idx_conversations_user ON conversations(user_id, updated_at)",
  "CREATE INDEX IF NOT EXISTS idx_messages_user_conversation ON messages(user_id, conversation_id)",
];
