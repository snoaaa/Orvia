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

/**
 * Migration 3 (#287): spaces kept offline and the files downloaded for them. `documents` (migration 1) gets the
 * version and size of the stored file; `current_version` holds the version number and `local_uri` the file.
 * `offline_spaces` is the user's choice (state, progress, last error), one row per user and space.
 */
export const MIGRATION_3_STATEMENTS: string[] = [
  ...addColumns("documents", ["version_id TEXT", "size_bytes INTEGER", "mime_type TEXT"]),
  `CREATE TABLE IF NOT EXISTS offline_spaces (
    user_id TEXT NOT NULL,
    space_id TEXT NOT NULL,
    space_name TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'off',
    total_bytes INTEGER NOT NULL DEFAULT 0,
    downloaded_bytes INTEGER NOT NULL DEFAULT 0,
    document_count INTEGER NOT NULL DEFAULT 0,
    error_kind TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (user_id, space_id)
  )`,
  "CREATE INDEX IF NOT EXISTS idx_documents_user_space ON documents(user_id, space_id)",
];

/**
 * Migration 4 (#289): questions asked offline, waiting to be sent. `id` is the client UUID sent as `clientRequestId`
 * so the API never stores a question twice. `sync_queue` (migration 1) has no user column and stays unused.
 */
export const MIGRATION_4_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS pending_questions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    conversation_id TEXT,
    space_id TEXT,
    space_name TEXT,
    space_ids_json TEXT NOT NULL DEFAULT '[]',
    question TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'queued',
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    server_message_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  "CREATE INDEX IF NOT EXISTS idx_pending_questions_user ON pending_questions(user_id, state, created_at)",
  "CREATE INDEX IF NOT EXISTS idx_pending_questions_conversation ON pending_questions(user_id, conversation_id)",
];
