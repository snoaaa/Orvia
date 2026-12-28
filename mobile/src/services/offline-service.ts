import {
  classifyOfflineDownloadError,
  hasEnoughDiskSpace,
  isLocalCopyForVersion,
  offlineFileName,
  planSpaceSync,
  summarizeDownloadable,
  type LocalOfflineDocument,
  type OfflineEstimateDocument,
} from "@/utils/offline-download";
import { DownloadTask, Directory, File, Paths } from "expo-file-system";
import { apiClient, getAccessToken, getCurrentBaseUrl } from "./api";
import { fetchOfflineEstimate } from "./offline-api";
import type { OfflineService, OfflineSpaceTarget } from "./offline-service.types";
import { OFFLINE_FILES_DIRECTORY, localStorage, type OfflineSpaceRecord } from "./storage";

export { fetchOfflineEstimate };

type RunStatus = "running" | "pausing" | "paused" | "cancelled";

interface Run {
  status: RunStatus;
  task: DownloadTask | null;
  wake: (() => void) | null;
}

/** One download per space at a time, and only one space downloads at once (foreground, one file at a time). */
const runs = new Map<string, Run>();
let queueTail: Promise<void> = Promise.resolve();
const listeners = new Set<(userId: string, record: OfflineSpaceRecord) => void>();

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
  await localStorage.saveOfflineSpace(userId, record).catch(() => {});
  emit(userId, record);
}

function spaceDirectory(userId: string, spaceId: string): Directory {
  return new Directory(Paths.document, OFFLINE_FILES_DIRECTORY, safeSegment(userId), safeSegment(spaceId));
}

function safeSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, "_");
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

function throwIfCancelled(run: Run): void {
  if (run.status === "cancelled") {
    const err = new Error("Download cancelled");
    err.name = "AbortError";
    throw err;
  }
}

/** Blocks while the run is paused; returns when it is resumed, throws when it is cancelled. */
async function waitWhilePaused(run: Run, onPaused: () => Promise<void>): Promise<void> {
  if (run.status === "pausing") {
    run.status = "paused";
    await onPaused();
  }
  while (run.status === "paused") {
    await new Promise<void>((resolve) => {
      run.wake = resolve;
    });
    run.wake = null;
  }
  throwIfCancelled(run);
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
  throwIfCancelled(run);
  await waitWhilePaused(run, onPaused);
  await onResumed();

  // A cheap authenticated call first: api-client refreshes an expired access token, so a long download
  // does not fail on a stale one.
  await apiClient.get("/auth/me");

  const dir = spaceDirectory(userId, doc.spaceId);
  dir.create({ intermediates: true, idempotent: true });
  const file = new File(dir, offlineFileName(doc.documentId, doc.versionId, doc.mimeType));
  if (file.exists) file.delete();

  const token = getAccessToken();
  const task = File.createDownloadTask(documentUrl(doc), file, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    onProgress: ({ bytesWritten }) => onBytes(bytesWritten),
  });
  run.task = task;
  try {
    let result = await task.downloadAsync();
    // `null` means the task was paused: wait, then continue from where it stopped.
    while (result === null) {
      throwIfCancelled(run);
      await waitWhilePaused(run, onPaused);
      await onResumed();
      result = await task.resumeAsync();
    }
    throwIfCancelled(run);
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
    record = { ...record, ...patch, updatedAt: new Date().toISOString() };
    await persist(userId, record);
  };

  try {
    const previous = (await localStorage.getOfflineSpaces(userId)).find((r) => r.spaceId === space.spaceId);
    if (previous) record = { ...record, downloadedBytes: previous.downloadedBytes };
    await update({ state: "downloading", errorKind: null });

    const estimate = await fetchOfflineEstimate(space.spaceId);
    throwIfCancelled(run);
    const remote = estimate.documents.filter((d) => d.spaceId === space.spaceId);
    const local = await localStorage.getOfflineDocuments(userId, space.spaceId);
    const plan = planSpaceSync(remote, local);
    const wanted = summarizeDownloadable(remote);

    // Documents that disappeared (no longer readable or available) are removed right away.
    for (const doc of plan.gone) {
      deleteFile(doc.localUri);
      await localStorage.deleteOfflineDocument(userId, doc.documentId).catch(() => {});
    }

    const doneBefore = local
      .filter((d) => !plan.gone.includes(d) && !plan.replaced.includes(d))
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
    await update({ totalBytes: wanted.totalBytes, documentCount: wanted.documentCount, downloadedBytes: finishedBytes });

    let lastEmit = 0;
    const onPaused = () => update({ state: "paused" });
    const onResumed = () => update({ state: "downloading" });

    for (const doc of plan.toDownload) {
      try {
        const stored = await downloadOne(
          userId,
          run,
          doc,
          (bytes) => {
            const now = Date.now();
            if (now - lastEmit < 250) return;
            lastEmit = now;
            record = { ...record, downloadedBytes: finishedBytes + bytes, updatedAt: new Date().toISOString() };
            emit(userId, record);
          },
          onPaused,
          onResumed,
        );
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
        if (kind === "forbidden" || kind === "not_found") continue;
        throw err;
      }
    }

    await update({ state: "ready", errorKind: null, downloadedBytes: finishedBytes });
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") return;
    await update({ state: "error", errorKind: classifyOfflineDownloadError(err) });
  }
}

function enqueue(job: () => Promise<void>): Promise<void> {
  const next = queueTail.then(job, job);
  queueTail = next.catch(() => {});
  return next;
}

export const offlineService: OfflineService = {
  isSupported: true,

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
    const run: Run = { status: "running", task: null, wake: null };
    runs.set(space.spaceId, run);
    // Show the choice at once (keeping the sizes already known); the download waits for its turn.
    const previous = (await localStorage.getOfflineSpaces(userId).catch(() => [])).find(
      (r) => r.spaceId === space.spaceId,
    );
    await persist(userId, {
      spaceId: space.spaceId,
      spaceName: space.spaceName,
      state: "downloading",
      totalBytes: previous?.totalBytes ?? 0,
      downloadedBytes: previous?.downloadedBytes ?? 0,
      documentCount: previous?.documentCount ?? 0,
      errorKind: null,
      updatedAt: new Date().toISOString(),
    });
    void enqueue(async () => {
      try {
        if (run.status !== "cancelled") await runSpace(userId, space, run);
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
    }
  },

  async resume(userId, space) {
    const run = runs.get(space.spaceId);
    if (run && (run.status === "paused" || run.status === "pausing")) {
      run.status = "running";
      run.wake?.();
      return;
    }
    // Nothing in memory (app restarted, or the last attempt failed): start again, finished documents are kept.
    await this.start(userId, space);
  },

  stopAll() {
    for (const run of runs.values()) {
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
    await removeSpaceFiles(userId, spaceId);
    await localStorage.deleteOfflineSpace(userId, spaceId).catch(() => {});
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

  async syncAll(userId) {
    const spaces = (await localStorage.getOfflineSpaces(userId)).filter((s) => s.state === "ready");
    if (spaces.length === 0) return;
    let estimate;
    try {
      estimate = await fetchOfflineEstimate();
    } catch (err) {
      const kind = classifyOfflineDownloadError(err);
      // Offline or server trouble: keep what is stored. Access taken away: remove everything.
      if (kind === "forbidden") {
        for (const space of spaces) await this.remove(userId, space.spaceId);
      }
      return;
    }
    const stillListed = new Set(estimate.spaces.map((s) => s.spaceId));
    for (const space of spaces) {
      if (!stillListed.has(space.spaceId)) {
        // The user can no longer read anything in this space.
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

