/**
 * Which local cache tables are wiped when the session ends or the local data is reset (#291).
 *
 * Pure lists so the wipe rules are unit-tested (mobile/scripts/offline-cleanup.test.cjs) and used by
 * `storage/database.ts`. On logout, a revoked session or a suspended account every user-data table, user-scoped
 * preference key, and every downloaded file is removed. A sync reset (`reset: true` from `GET /mobile-sync/changes`)
 * empties only the server-derived data and keeps the questions the user asked offline, which were never sent.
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

/** User-scoped keys inside `app_preferences` that must be cleared on logout, revocation, or suspension (#291). */
export const USER_SCOPED_PREFERENCE_PREFIXES = [
  "sync_feed_cursor:",
  "offline_spaces_complete:",
] as const;

/** True when an `app_preferences` key stores per-user sync state rather than device-wide settings. */
export function isUserScopedPreferenceKey(key: string): boolean {
  return USER_SCOPED_PREFERENCE_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/** Folder segment safe for the per-user downloaded files (`<document dir>/offline/<segment>/...`). */
export function localFilesDirectorySegment(userId: string): string {
  return userId.replace(/[^a-zA-Z0-9_-]/g, "_");
}
