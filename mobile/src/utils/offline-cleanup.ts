/**
 * Which local cache tables are wiped when the session ends or the local data is reset (#291).
 *
 * Pure lists so the wipe rules are unit-tested (mobile/scripts/offline-cleanup.test.cjs) and used by
 * `storage/database.ts`. On logout, a revoked session or a suspended account every user-data table and every
 * downloaded file is removed. A sync reset (`reset: true` from `GET /mobile-sync/changes`) empties only the
 * server-derived data and keeps the questions the user asked offline, which were never sent.
 */

/** Every table holding user data: wiped on logout, revoked session or suspension. */
export const OFFLINE_DATA_TABLES = [
  "offline_spaces",
  "message_references",
  "saved_answers",
  "messages",
  "conversations",
  "documents",
  "spaces",
  "sync_queue",
  "pending_questions",
] as const;

/** Server-derived rows: cleared before re-applying a sync page whose cursor was reset. */
export const SYNCED_DATA_TABLES = [
  "offline_spaces",
  "message_references",
  "saved_answers",
  "messages",
  "conversations",
  "documents",
  "spaces",
] as const;

/** Tables/preferences that hold device state rather than server content: never touched by a logout wipe. */
export const KEPT_DEVICE_TABLES = ["app_preferences", "schema_migrations"] as const;

/** Folder segment safe for the per-user downloaded files (`<document dir>/offline/<segment>/...`). */
export function localFilesDirectorySegment(userId: string): string {
  return userId.replace(/[^a-zA-Z0-9_-]/g, "_");
}
