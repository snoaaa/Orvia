import {
  EMPTY_SYNC_FEED_RESULT,
  buildSyncChangesPath,
  runSyncFeed,
  syncCursorKey,
  type SyncFeedRunResult,
  type SyncPage,
  type SyncRemovals,
} from "@/utils/sync-feed";
import { apiClient } from "./api";
import { offlineService } from "./offline-service";
import { getOfflineOwner, localStorage } from "./storage";

interface RunningSync {
  userId: string;
  controller: AbortController;
  promise: Promise<SyncFeedRunResult>;
}

let running: RunningSync | null = null;

/**
 * Applies the removals of one sync page (#291): rows of the local SQLite cache and downloaded files of the
 * spaces/documents the server sends as `delete`. Cited passages of a removed document are flagged unavailable
 * so the offline search and the cached answers stop presenting them as readable. Errors bubble up so the
 * page's cursor is not saved and the next sync replays the page.
 */
async function applyRemovals(userId: string, plan: SyncRemovals): Promise<void> {
  for (const spaceId of plan.spaces) {
    if (getOfflineOwner() !== userId) return;
    const documents = await localStorage.getOfflineDocuments(userId, spaceId);
    for (const document of documents) {
      if (getOfflineOwner() !== userId) return;
      await localStorage.markDocumentReferencesUnavailable(userId, document.documentId);
    }
    await offlineService.remove(userId, spaceId);
    await localStorage.deleteCachedSpace(userId, spaceId);
  }
  for (const documentId of plan.documents) {
    if (getOfflineOwner() !== userId) return;
    await offlineService.removeDocument(userId, documentId);
  }
  for (const conversationId of plan.conversations) {
    if (getOfflineOwner() !== userId) return;
    await localStorage.deleteOfflineConversation(userId, conversationId);
  }
  for (const messageId of plan.messages) {
    if (getOfflineOwner() !== userId) return;
    await localStorage.deleteOfflineMessage(userId, messageId);
  }
  for (const savedAnswerId of plan.savedAnswers) {
    if (getOfflineOwner() !== userId) return;
    await localStorage.deleteOfflineSavedAnswer(userId, savedAnswerId);
  }
}

async function runFeedSync(userId: string, signal: AbortSignal): Promise<SyncFeedRunResult> {
  if (getOfflineOwner() !== userId || signal.aborted) return EMPTY_SYNC_FEED_RESULT;
  return runSyncFeed({
    fetchPage: (cursor, reqSignal) => apiClient.get<SyncPage>(buildSyncChangesPath(cursor), { signal: reqSignal }),
    readCursor: () => localStorage.getPreference(syncCursorKey(userId)),
    saveCursor: (cursor) => localStorage.setPreference(syncCursorKey(userId), cursor),
    applyRemovals: (plan) => applyRemovals(userId, plan),
    clearSyncedData: async () => {
      offlineService.stopAll();
      await localStorage.clearSyncedData(userId);
    },
    isActive: () => getOfflineOwner() === userId && !signal.aborted,
    signal,
  });
}

/**
 * Differential sync feed (#291): at the next sync, removes the local data the server marks as no longer
 * accessible (`GET /mobile-sync/changes` → `delete` items), page by page, with the cursor stored on the device
 * so an interrupted pass resumes where it stopped. Upserts of content are not applied here: the screens refresh
 * through their own routes; `access` upserts signal the session to refresh live permissions. Safe to call often:
 * one pass at a time, per user.
 */
export const syncFeedService = {
  sync(userId: string): Promise<SyncFeedRunResult> {
    if (!userId) return Promise.resolve(EMPTY_SYNC_FEED_RESULT);
    if (running && !running.controller.signal.aborted) {
      if (running.userId === userId) return running.promise;
      // Another account's pass is still finishing: start this one after it, never in parallel.
      const previous = running.promise.catch(() => EMPTY_SYNC_FEED_RESULT);
      return previous.then(() => syncFeedService.sync(userId));
    }
    const controller = new AbortController();
    const entry: RunningSync = {
      userId,
      controller,
      promise: Promise.resolve(EMPTY_SYNC_FEED_RESULT),
    };
    entry.promise = runFeedSync(userId, controller.signal).finally(() => {
      if (running === entry) running = null;
    });
    running = entry;
    return entry.promise;
  },

  /** Aborts any in-flight sync pass (called on logout, session revocation, or suspension). */
  stop(): void {
    if (!running) return;
    running.controller.abort();
    running = null;
  },

  /** True while a pass is in flight (used by tests and diagnostics). */
  isRunning(): boolean {
    return running !== null && !running.controller.signal.aborted;
  },
};
