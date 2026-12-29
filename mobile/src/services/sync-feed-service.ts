import {
  buildSyncChangesPath,
  runSyncFeed,
  syncCursorKey,
  type SyncPage,
  type SyncRemovals,
} from "@/utils/sync-feed";
import { apiClient } from "./api";
import { offlineService } from "./offline-service";
import { getOfflineOwner, localStorage } from "./storage";

interface RunningSync {
  userId: string;
  promise: Promise<void>;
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
    const documents = await localStorage.getOfflineDocuments(userId, spaceId);
    for (const document of documents) {
      await localStorage.markDocumentReferencesUnavailable(userId, document.documentId);
    }
    await offlineService.remove(userId, spaceId);
    await localStorage.deleteCachedSpace(userId, spaceId);
  }
  for (const documentId of plan.documents) {
    await offlineService.removeDocument(userId, documentId);
  }
  for (const conversationId of plan.conversations) {
    await localStorage.deleteOfflineConversation(userId, conversationId);
  }
  for (const messageId of plan.messages) {
    await localStorage.deleteOfflineMessage(userId, messageId);
  }
  for (const savedAnswerId of plan.savedAnswers) {
    await localStorage.deleteOfflineSavedAnswer(userId, savedAnswerId);
  }
}

async function runFeedSync(userId: string): Promise<void> {
  if (getOfflineOwner() !== userId) return;
  await runSyncFeed({
    fetchPage: (cursor) => apiClient.get<SyncPage>(buildSyncChangesPath(cursor)),
    readCursor: () => localStorage.getPreference(syncCursorKey(userId)),
    saveCursor: (cursor) => localStorage.setPreference(syncCursorKey(userId), cursor),
    applyRemovals: (plan) => applyRemovals(userId, plan),
    clearSyncedData: async () => {
      offlineService.stopAll();
      await localStorage.clearSyncedData(userId);
    },
    isActive: () => getOfflineOwner() === userId,
  });
}

/**
 * Differential sync feed (#291): at the next sync, removes the local data the server marks as no longer
 * accessible (`GET /mobile-sync/changes` → `delete` items), page by page, with the cursor stored on the device
 * so an interrupted pass resumes where it stopped. Upserts are not applied here: the screens refresh through
 * their own routes. Safe to call often: one pass at a time, per user.
 */
export const syncFeedService = {
  sync(userId: string): Promise<void> {
    if (!userId) return Promise.resolve();
    if (running) {
      if (running.userId === userId) return running.promise;
      // Another account's pass is still finishing: start this one after it, never in parallel.
      const previous = running.promise.catch(() => {});
      return previous.then(() => syncFeedService.sync(userId));
    }
    const entry: RunningSync = { userId, promise: Promise.resolve() };
    entry.promise = runFeedSync(userId).finally(() => {
      if (running === entry) running = null;
    });
    running = entry;
    return entry.promise;
  },

  /** True while a pass is in flight (used by tests and diagnostics). */
  isRunning(): boolean {
    return running !== null;
  },
};
