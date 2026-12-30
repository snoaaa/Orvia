import {
  classifyOfflineDownloadError,
  hasEnoughDiskSpace,
  isLocalCopyForVersion,
  offlineFileName,
  planSpaceSync,
  reconcileOfflineSpaceRecord,
  summarizeDownloadable,
  type LocalOfflineDocument,
  type OfflineEstimateDocument,
} from "@/utils/offline-download";
import { DownloadTask, Directory, File, Paths } from "expo-file-system";
import { apiClient, getAccessToken, getCurrentBaseUrl } from "./api";
import { fetchOfflineEstimate } from "./offline-api";
import type { OfflineService, OfflineSpaceTarget } from "./offline-service.types";
import {
  getOfflineOwner,
  OFFLINE_FILES_DIRECTORY,
  localStorage,
  type OfflineSpaceRecord,
} from "./storage";

export { fetchOfflineEstimate };

type RunStatus = "running" | "pausing" | "paused" | "cancelled";

interface Run {
  userId: string;
  generation: number;
  status: RunStatus;
  task: DownloadTask | null;
  wake: (() => void) | null;
  pauseCallback: (() => Promise<void>) | null;
  resumeCallback: (() => Promise<void>) | null;
}

/** One download per space at a time, and only one space downloads at once (foreground, one file at a time). */
const runs = new Map<string, Run>();
const generations = new Map<string, number>();
let queueTail: Promise<void> = Promise.resolve();
const listeners = new Set<(userId: string, record: OfflineSpaceRecord) => void>();

function nextGeneration(spaceId: string): number {
  const next = (generations.get(spaceId) ?? 0) + 1;
  generations.set(spaceId, next);
  return next;
}

function isCurrentRun(run: Run, spaceId: string): boolean {
  return (
    run.status !== "cancelled" &&
    generations.get(spaceId) === run.generation &&
    getOfflineOwner() === run.userId
  );
}

function abortError(): Error {
  const err = new Error("Download cancelled");
  err.name = "AbortError";
  return err;
}

function emit(userId: string, record: OfflineSpaceRecord): void {
  for (const listener of listeners) {
    try {
      listener(userId, record);
    } catch {
      // A broken listener must not stop a download.
    }
  }
}

async function persist(userId: string, record: OfflineSpaceRecord): Promise<void> {
  if (getOfflineOwner() !== userId) return;
  await localStorage.saveOfflineSpace(userId, record).catch(() => {});
  if (getOfflineOwner() !== userId) return;
  emit(userId, record);
}

function spaceDirectory(userId: string, spaceId: string): Directory {
  return new Directory(Paths.document, OFFLINE_FILES_DIRECTORY, safeSegment(userId), safeSegment(spaceId));
}

function safeSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, "_");
}

/**
 * A document the user lost access to (#288): the passages of it that old answers cite are flagged removed, so the
 * on-device search stops returning them. Online, opening the conversation later refreshes the real availability.
 */
async function forgetCitedPassages(userId: string, documentIds: readonly string[]): Promise<void> {
  for (const documentId of documentIds) {
    await localStorage.markDocumentReferencesUnavailable(userId, documentId).catch(() => {});
  }
}

async function forgetCitedPassagesOfSpace(userId: string, spaceId: string): Promise<void> {
  const documents = await localStorage.getOfflineDocuments(userId, spaceId).catch(() => []);
  await forgetCitedPassages(
    userId,
    documents.map((doc) => doc.documentId),
  );
}

function deleteFile(uri: string): void {
  try {
    const file = new File(uri);
    if (file.exists) file.delete();
  } catch {
    // Already gone.
  }
}

function documentUrl(doc: OfflineEstimateDocument): string {
  return `${getCurrentBaseUrl()}/documents/${encodeURIComponent(doc.documentId)}/versions/${encodeURIComponent(doc.versionId)}/stream`;
}

function throwIfCancelled(run: Run, spaceId: string): void {
  if (!isCurrentRun(run, spaceId)) {
    throw abortError();
  }
}

/** Blocks while the run is paused; returns when it is resumed, throws when it is cancelled. */
async function waitWhilePaused(
  run: Run,
  spaceId: string,
  onPaused: () => Promise<void>,
): Promise<void> {
  throwIfCancelled(run, spaceId);
  if (run.status === "pausing") {
    run.status = "paused";
    await onPaused();
  }
  while (run.status === "paused") {
    throwIfCancelled(run, spaceId);
    await new Promise<void>((resolve) => {
      run.wake = resolve;
    });
    run.wake = null;
  }
  throwIfCancelled(run, spaceId);
}

async function removeSpaceFiles(userId: string, spaceId: string): Promise<void> {
  const docs = await localStorage.getOfflineDocuments(userId, spaceId).catch(() => []);
  for (const doc of docs) {
    deleteFile(doc.localUri);
    await localStorage.deleteOfflineDocument(userId, doc.documentId).catch(() => {});
  }
  try {
    const dir = spaceDirectory(userId, spaceId);
    if (dir.exists) dir.delete();
  } catch {
    // Best effort.
  }
}

async function downloadOne(
  userId: string,
  run: Run,
  doc: OfflineEstimateDocument,
  onBytes: (bytes: number) => void,
  onPaused: () => Promise<void>,
  onResumed: () => Promise<void>,
): Promise<LocalOfflineDocument> {
  throwIfCancelled(run, doc.spaceId);
  await waitWhilePaused(run, doc.spaceId, onPaused);
  await onResumed();

  // A cheap authenticated call first: api-client refreshes an expired access token, so a long download
  // does not fail on a stale one.
  await apiClient.get("/auth/me");
  throwIfCancelled(run, doc.spaceId);

  const dir = spaceDirectory(userId, doc.spaceId);
  dir.create({ intermediates: true, idempotent: true });
  const file = new File(dir, offlineFileName(doc.documentId, doc.versionId, doc.mimeType));
  if (file.exists) file.delete();

  const createTask = (authToken: string | null) => {
    const next = File.createDownloadTask(documentUrl(doc), file, {
      headers: authToken ? { Authorization: `Bearer ${authToken}` } : {},
      onProgress: ({ bytesWritten }) => onBytes(bytesWritten),
    });
    run.task = next;
    return next;
  };

  let token = getAccessToken();
  let task = createTask(token);
  try {
    let result = await task.downloadAsync();
    // `null` means the task was paused: wait, then continue (refreshing rotated tokens or restarting if iOS lacks resumeData).
    while (result === null) {
      throwIfCancelled(run, doc.spaceId);
      await waitWhilePaused(run, doc.spaceId, onPaused);
      await onResumed();

      const tokenBefore = token;
      await apiClient.get("/auth/me");
      throwIfCancelled(run, doc.spaceId);
      const freshToken = getAccessToken();
      if (freshToken !== tokenBefore) {
        try {
          task.release();
        } catch {
          // Already released.
        }
        token = freshToken;
        if (file.exists) file.delete();
        task = createTask(token);
        result = await task.downloadAsync();
        continue;
      }

      try {
        result = await task.resumeAsync();
      } catch (err) {
        const kind = classifyOfflineDownloadError(err);
        const missingResumeData =
          err instanceof Error && /no resume data/i.test(err.message);
        if (!missingResumeData && kind !== "unauthorized") {
          throw err;
        }
        try {
          task.release();
        } catch {
          // Already released.
        }
        await apiClient.get("/auth/me");
        throwIfCancelled(run, doc.spaceId);
        token = getAccessToken();
        if (file.exists) file.delete();
        task = createTask(token);
        result = await task.downloadAsync();
      }
    }
    throwIfCancelled(run, doc.spaceId);
    if (!file.exists || file.size === 0) {
      throw new Error("Downloaded file is empty");
    }
    return {
      documentId: doc.documentId,
      spaceId: doc.spaceId,
      title: doc.title,
      versionId: doc.versionId,
      versionNo: doc.versionNo,
      mimeType: doc.mimeType,
      sizeBytes: file.size,
      localUri: file.uri,
    };
  } catch (err) {
    deleteFile(file.uri);
    if (!isCurrentRun(run, doc.spaceId)) {
      throw abortError();
    }
    throw err;
  } finally {
    run.task = null;
    try {
      task.release();
    } catch {
      // Already released.
    }
  }
}

async function runSpace(userId: string, space: OfflineSpaceTarget, run: Run): Promise<void> {
  const base: OfflineSpaceRecord = {
    spaceId: space.spaceId,
    spaceName: space.spaceName,
    state: "downloading",
    totalBytes: 0,
    downloadedBytes: 0,
    documentCount: 0,
    errorKind: null,
    updatedAt: new Date().toISOString(),
  };
  let record = base;
  const update = async (patch: Partial<OfflineSpaceRecord>) => {
    throwIfCancelled(run, space.spaceId);
    record = { ...record, ...patch, updatedAt: new Date().toISOString() };
    await persist(userId, record);
  };
  run.pauseCallback = () => update({ state: "paused" });
  run.resumeCallback = () => update({ state: "downloading", errorKind: null });

  try {
    const previous = (await localStorage.getOfflineSpaces(userId)).find((r) => r.spaceId === space.spaceId);
    if (previous) {
      record = {
        ...record,
        totalBytes: previous.totalBytes,
        downloadedBytes: previous.downloadedBytes,
        documentCount: previous.documentCount,
      };
    }
    await waitWhilePaused(run, space.spaceId, async () => update({ state: "paused" }));
    await update({ state: "downloading", errorKind: null });

    const estimate = await fetchOfflineEstimate(space.spaceId);
    throwIfCancelled(run, space.spaceId);
    await waitWhilePaused(run, space.spaceId, async () => update({ state: "paused" }));
    const remote = estimate.documents.filter((d) => d.spaceId === space.spaceId);
    const local = await localStorage.getOfflineDocuments(userId, space.spaceId);
    const plan = planSpaceSync(remote, local);
    const wanted = summarizeDownloadable(remote);

    // Documents that disappeared are removed only when the server returned a complete space listing.
    if (!estimate.truncated) {
      for (const doc of plan.gone) {
        throwIfCancelled(run, space.spaceId);
        deleteFile(doc.localUri);
        await localStorage.deleteOfflineDocument(userId, doc.documentId).catch(() => {});
        await forgetCitedPassages(userId, [doc.documentId]);
      }
    }

    const doneBefore = local
      .filter((d) => (estimate.truncated || !plan.gone.includes(d)) && !plan.replaced.includes(d))
      .reduce((sum, d) => sum + (d.sizeBytes ?? 0), 0);
    const toFetchBytes = plan.toDownload.reduce((sum, d) => sum + (d.sizeBytes ?? 0), 0);

    // Storage check before anything is written (the real size comes from the server's measure).
    const free = Paths.availableDiskSpace;
    if (Number.isFinite(free) && !hasEnoughDiskSpace(toFetchBytes, free)) {
      await update({
        state: "error",
        errorKind: "storage_full",
        totalBytes: wanted.totalBytes,
        documentCount: wanted.documentCount,
        downloadedBytes: doneBefore,
      });
      return;
    }

    let finishedBytes = doneBefore;
    await update({
      state: "downloading",
      totalBytes: wanted.totalBytes,
      documentCount: wanted.documentCount,
      downloadedBytes: finishedBytes,
    });

    let lastEmit = 0;
    const onPaused = () => update({ state: "paused" });
    const onResumed = () => update({ state: "downloading", errorKind: null });

    for (const doc of plan.toDownload) {
      try {
        const stored = await downloadOne(
          userId,
          run,
          doc,
          (bytes) => {
            if (!isCurrentRun(run, space.spaceId)) return;
            const now = Date.now();
            if (now - lastEmit < 250) return;
            lastEmit = now;
            record = { ...record, downloadedBytes: finishedBytes + bytes, updatedAt: new Date().toISOString() };
            emit(userId, record);
          },
          onPaused,
          onResumed,
        );
        if (!isCurrentRun(run, space.spaceId)) {
          deleteFile(stored.localUri);
          throw abortError();
        }
        await localStorage.saveOfflineDocument(userId, stored);
        // The new version is stored: the older file can go.
        const old = plan.replaced.find((d) => d.documentId === doc.documentId);
        if (old && old.localUri !== stored.localUri) {
          deleteFile(old.localUri);
        }
        finishedBytes += stored.sizeBytes ?? 0;
        await update({ downloadedBytes: finishedBytes });
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") throw err;
        const kind = classifyOfflineDownloadError(err);
        // One document the user lost access to must not block the rest.
        if (kind === "forbidden" || kind === "not_found") {
          await forgetCitedPassages(userId, [doc.documentId]);
          continue;
        }
        throw err;
      }
    }

    await update({ state: "ready", errorKind: null, downloadedBytes: finishedBytes });
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") return;
    if (!isCurrentRun(run, space.spaceId)) return;
    record = {
      ...record,
      state: "error",
      errorKind: classifyOfflineDownloadError(err),
      updatedAt: new Date().toISOString(),
    };
    await persist(userId, record);
  }
}

function enqueue(job: () => Promise<void>): Promise<void> {
  const next = queueTail.then(job, job);
  queueTail = next.catch(() => {});
  return next;
}

export const offlineService: OfflineService = {
  isSupported: true,

  isRunning(spaceId) {
    const run = runs.get(spaceId);
    return Boolean(run && run.status !== "cancelled");
  },

  subscribe(listener) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },

  getFreeDiskSpace() {
    const free = Paths.availableDiskSpace;
    return Number.isFinite(free) ? free : null;
  },

  async start(userId, space) {
    const existing = runs.get(space.spaceId);
    if (existing && existing.status !== "cancelled") return;
    const generation = nextGeneration(space.spaceId);
    let latestRecord: OfflineSpaceRecord = {
      spaceId: space.spaceId,
      spaceName: space.spaceName,
      state: "downloading",
      totalBytes: 0,
      downloadedBytes: 0,
      documentCount: 0,
      errorKind: null,
      updatedAt: new Date().toISOString(),
    };
    const run: Run = {
      userId,
      generation,
      status: "running",
      task: null,
      wake: null,
      pauseCallback: async () => {
        if (!isCurrentRun(run, space.spaceId)) return;
        latestRecord = { ...latestRecord, state: "paused", updatedAt: new Date().toISOString() };
        await persist(userId, latestRecord);
      },
      resumeCallback: async () => {
        if (!isCurrentRun(run, space.spaceId)) return;
        latestRecord = {
          ...latestRecord,
          state: "downloading",
          errorKind: null,
          updatedAt: new Date().toISOString(),
        };
        await persist(userId, latestRecord);
      },
    };
    runs.set(space.spaceId, run);
    // Show the choice at once (keeping the sizes already known); the download waits for its turn.
    const previous = (await localStorage.getOfflineSpaces(userId).catch(() => [])).find(
      (r) => r.spaceId === space.spaceId,
    );
    if (!isCurrentRun(run, space.spaceId)) {
      if (runs.get(space.spaceId) === run) runs.delete(space.spaceId);
      return;
    }
    latestRecord = {
      spaceId: space.spaceId,
      spaceName: space.spaceName,
      state: run.status === "paused" || run.status === "pausing" ? "paused" : "downloading",
      totalBytes: previous?.totalBytes ?? 0,
      downloadedBytes: previous?.downloadedBytes ?? 0,
      documentCount: previous?.documentCount ?? 0,
      errorKind: null,
      updatedAt: new Date().toISOString(),
    };
    await persist(userId, latestRecord);
    void enqueue(async () => {
      try {
        if (isCurrentRun(run, space.spaceId)) await runSpace(userId, space, run);
      } finally {
        if (runs.get(space.spaceId) === run) runs.delete(space.spaceId);
      }
    });
  },

  async pause(spaceId) {
    const run = runs.get(spaceId);
    if (!run || run.status !== "running") return;
    run.status = "pausing";
    if (run.task) {
      try {
        await run.task.pauseAsync();
      } catch {
        // The loop notices `pausing` between files anyway.
      }
      if (run.status === "pausing" && !run.task) {
        run.status = "paused";
        await run.pauseCallback?.().catch(() => {});
      }
    } else {
      run.status = "paused";
      await run.pauseCallback?.().catch(() => {});
    }
  },

  async resume(userId, space) {
    const run = runs.get(space.spaceId);
    if (run && (run.status === "paused" || run.status === "pausing")) {
      run.status = "running";
      if (run.wake) {
        run.wake();
      } else {
        await run.resumeCallback?.().catch(() => {});
      }
      return;
    }
    // Nothing in memory (app restarted, or the last attempt failed): start again, finished documents are kept.
    await this.start(userId, space);
  },

  stopAll() {
    for (const [spaceId, run] of runs.entries()) {
      nextGeneration(spaceId);
      run.status = "cancelled";
      try {
        run.task?.cancel();
      } catch {
        // Already finished.
      }
      run.wake?.();
    }
    runs.clear();
  },

  async cancel(userId, spaceId) {
    nextGeneration(spaceId);
    const run = runs.get(spaceId);
    if (run) {
      run.status = "cancelled";
      try {
        run.task?.cancel();
      } catch {
        // Already finished.
      }
      run.wake?.();
    }
    await this.remove(userId, spaceId);
  },

  async remove(userId, spaceId) {
    const generation = nextGeneration(spaceId);
    await removeSpaceFiles(userId, spaceId);
    await localStorage.deleteOfflineSpace(userId, spaceId).catch(() => {});
    if (generations.get(spaceId) !== generation || getOfflineOwner() !== userId) return;
    emit(userId, {
      spaceId,
      spaceName: "",
      state: "off",
      totalBytes: 0,
      downloadedBytes: 0,
      documentCount: 0,
      errorKind: null,
      updatedAt: new Date().toISOString(),
    });
  },

  async removeDocument(userId, documentId) {
    if (getOfflineOwner() !== userId) return;
    const doc = await localStorage.getOfflineDocument(userId, documentId).catch(() => null);
    if (doc?.localUri) deleteFile(doc.localUri);
    await localStorage.deleteOfflineDocument(userId, documentId);
    // The document is gone for this user (#291): old answers must stop presenting its passages as available.
    await localStorage.markDocumentReferencesUnavailable(userId, documentId);
  },

  async syncAll(userId) {
    const storedSpaces = await localStorage.getOfflineSpaces(userId);
    for (const space of storedSpaces) {
      if (space.state === "downloading" && !runs.has(space.spaceId)) {
        await persist(userId, reconcileOfflineSpaceRecord(space, false));
      }
    }
    const spaces = storedSpaces.filter((s) => s.state === "ready");
    if (spaces.length === 0) return;
    let estimate;
    try {
      estimate = await fetchOfflineEstimate();
    } catch (err) {
      const kind = classifyOfflineDownloadError(err);
      // Offline or server trouble: keep what is stored. Access taken away: remove everything.
      if (kind === "forbidden") {
        for (const space of spaces) {
          await forgetCitedPassagesOfSpace(userId, space.spaceId);
          await this.remove(userId, space.spaceId);
        }
      }
      return;
    }
    const stillListed = new Set(estimate.spaces.map((s) => s.spaceId));
    for (const space of spaces) {
      if (getOfflineOwner() !== userId) return;
      if (!stillListed.has(space.spaceId)) {
        // The user can no longer read anything in this space.
        await forgetCitedPassagesOfSpace(userId, space.spaceId);
        await this.remove(userId, space.spaceId);
      } else {
        await this.start(userId, { spaceId: space.spaceId, spaceName: space.spaceName });
      }
    }
  },

  async findLocalCopy(userId, documentId, versionRef) {
    const doc = await localStorage.getOfflineDocument(userId, documentId).catch(() => null);
    if (!doc || !doc.localUri) return null;
    if (!isLocalCopyForVersion(doc, versionRef)) return null;
    try {
      const file = new File(doc.localUri);
      if (file.exists) return doc;
    } catch {
      // Fall through to cleanup.
    }
    // The file vanished (storage cleared by the system): forget the stale row.
    await localStorage.deleteOfflineDocument(userId, documentId).catch(() => {});
    return null;
  },
};

