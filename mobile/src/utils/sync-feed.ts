/**
 * Rules of the sync feed, used to remove what the server says the user may no longer see (#291).
 *
 * `GET /mobile-sync/changes` returns, page by page, what changed for the signed-in user since the last cursor:
 * `upsert` (add or replace) or `delete` (remove from the device). On the phone the feed is applied for its
 * removals and access-change signal: spaces, documents, conversations, messages and saved answers the server
 * sends as `delete` are removed from the local cache (and downloaded files for spaces/documents), and an `access`
 * item triggers a live permission refresh. Upserts of content are ignored here because the screens already cache
 * what they load through their own routes.
 *
 * Everything in this file is pure so the rules are unit-tested (mobile/scripts/sync-feed.test.cjs).
 */

export const SYNC_CHANGES_PATH = "/mobile-sync/changes";

/** One change of a sync page, as sent by the API (`SyncItemEntity`). */
export interface SyncChangeItem {
  entityType: string;
  entityId: string;
  operation: string;
  data?: unknown;
}

/** One page of `GET /mobile-sync/changes` (`SyncPageEntity`). */
export interface SyncPage {
  changes: SyncChangeItem[];
  nextCursor: string;
  hasMore: boolean;
  /** The cursor was no longer known: empty the synced data before applying this page. */
  reset?: boolean;
}

/** Ids the device must remove, grouped by local table / files. */
export interface SyncRemovals {
  spaces: string[];
  documents: string[];
  conversations: string[];
  messages: string[];
  savedAnswers: string[];
}

export type SyncRemovalBucket = keyof SyncRemovals;

/** Preference holding the last cursor applied on this device, per user. */
export function syncCursorKey(userId: string): string {
  return `sync_feed_cursor:${userId}`;
}

/** Path of the feed for a cursor (absent/null on the first sync). */
export function buildSyncChangesPath(cursor?: string | null): string {
  const trimmed = typeof cursor === "string" ? cursor.trim() : "";
  return trimmed ? `${SYNC_CHANGES_PATH}?cursor=${encodeURIComponent(trimmed)}` : SYNC_CHANGES_PATH;
}

/** True when the server marks the item as something the device must remove. */
export function isSyncRemoval(item: SyncChangeItem | null | undefined): boolean {
  if (!item) return false;
  const operation = typeof item.operation === "string" ? item.operation.trim().toLowerCase() : "";
  // The contract: a `delete` carries `data: null`. Missing content means the item could not be loaded for the
  // user any more (it was lost since the list was compared), so the device must not keep it either.
  return operation === "delete" || item.data === null || item.data === undefined;
}

/** True when a sync page includes an updated `access` snapshot (roles/permissions/schools changed, #285/#291). */
export function hasAccessChange(changes: readonly SyncChangeItem[] | null | undefined): boolean {
  for (const item of changes ?? []) {
    if (!item || typeof item.entityType !== "string") continue;
    if (item.entityType.trim().toLowerCase() !== "access") continue;
    const operation = typeof item.operation === "string" ? item.operation.trim().toLowerCase() : "";
    if (operation !== "delete" && item.data !== null && item.data !== undefined) {
      return true;
    }
  }
  return false;
}

function removalBucket(entityType: unknown): SyncRemovalBucket | null {
  if (typeof entityType !== "string") return null;
  switch (entityType.trim().toLowerCase()) {
    case "space":
      return "spaces";
    case "document":
      return "documents";
    case "conversation":
      return "conversations";
    case "message":
      return "messages";
    case "saved_answer":
    case "savedanswer":
      return "savedAnswers";
    default:
      // `access` updates session permissions via `hasAccessChange`; unknown types are ignored.
      return null;
  }
}

/**
 * Groups the `delete` items of one page into the removals to apply, without duplicates. Upserts, `access` items,
 * unknown entity types and items without an id are ignored.
 */
export function planSyncRemovals(changes: readonly SyncChangeItem[] | null | undefined): SyncRemovals {
  const plan: SyncRemovals = {
    spaces: [],
    documents: [],
    conversations: [],
    messages: [],
    savedAnswers: [],
  };
  const seen: Record<SyncRemovalBucket, Set<string>> = {
    spaces: new Set(),
    documents: new Set(),
    conversations: new Set(),
    messages: new Set(),
    savedAnswers: new Set(),
  };
  for (const item of changes ?? []) {
    if (!item || !isSyncRemoval(item)) continue;
    const bucket = removalBucket(item.entityType);
    if (!bucket) continue;
    const id = typeof item.entityId === "string" ? item.entityId.trim() : "";
    if (!id || seen[bucket].has(id)) continue;
    seen[bucket].add(id);
    plan[bucket].push(id);
  }
  return plan;
}

/** Number of ids in a removal plan. */
export function countSyncRemovals(plan: SyncRemovals): number {
  return (
    plan.spaces.length +
    plan.documents.length +
    plan.conversations.length +
    plan.messages.length +
    plan.savedAnswers.length
  );
}

/** True when the page asks to empty the synced data before applying it. */
export function shouldResetSyncData(page: { reset?: boolean } | null | undefined): boolean {
  return page?.reset === true;
}

/** Everything the sync loop needs, injected so the resume/reset/removal rules are unit-tested. */
export interface SyncFeedDeps {
  fetchPage(cursor: string | null, signal?: AbortSignal): Promise<SyncPage>;
  readCursor(): Promise<string | null>;
  saveCursor(cursor: string): Promise<void>;
  applyRemovals(removals: SyncRemovals): Promise<void>;
  clearSyncedData(): Promise<void>;
  /** False once the user of the pass is no longer the owner of the device data (logout during a sync). */
  isActive?: () => boolean;
  signal?: AbortSignal;
}

export interface SyncFeedRunResult {
  pages: number;
  removals: number;
  reset: boolean;
  accessChanged: boolean;
}

export const EMPTY_SYNC_FEED_RESULT: SyncFeedRunResult = {
  pages: 0,
  removals: 0,
  reset: false,
  accessChanged: false,
};

/** Upper bound of pages per pass: a broken server can never keep the loop alive forever. */
export const SYNC_FEED_MAX_PAGES = 1000;

/**
 * Runs one pass of the feed until the server answers `hasMore: false`.
 *
 * - The cursor is saved only after the removals of that page were applied, so an interruption replays the page
 *   instead of losing its removals (the operations are idempotent).
 * - `reset: true` empties the synced data before applying the page.
 * - `access` items set `accessChanged: true` so the session refreshes live roles/permissions.
 * - The pass stops as soon as `isActive()` returns false or `signal` aborts.
 */
export async function runSyncFeed(deps: SyncFeedDeps): Promise<SyncFeedRunResult> {
  const result: SyncFeedRunResult = { pages: 0, removals: 0, reset: false, accessChanged: false };
  const active = () => (!deps.signal?.aborted) && (deps.isActive ? deps.isActive() : true);
  if (!active()) return result;
  let cursor = await deps.readCursor();

  for (let pageIndex = 0; pageIndex < SYNC_FEED_MAX_PAGES; pageIndex++) {
    if (!active()) return result;
    const page = await deps.fetchPage(cursor, deps.signal);
    if (!page || typeof page !== "object") {
      throw new Error("Invalid sync page");
    }
    if (!active()) return result;

    if (shouldResetSyncData(page)) {
      result.reset = true;
      await deps.clearSyncedData();
      if (!active()) return result;
    }

    if (hasAccessChange(page.changes)) {
      result.accessChanged = true;
    }

    const removals = planSyncRemovals(page.changes);
    const removalCount = countSyncRemovals(removals);
    if (removalCount > 0) {
      await deps.applyRemovals(removals);
      result.removals += removalCount;
      if (!active()) return result;
    }

    const nextCursor = typeof page.nextCursor === "string" ? page.nextCursor.trim() : "";
    if (nextCursor) {
      await deps.saveCursor(nextCursor);
    }
    result.pages += 1;

    if (!page.hasMore || !nextCursor || nextCursor === cursor) {
      return result;
    }
    cursor = nextCursor;
  }
  return result;
}
