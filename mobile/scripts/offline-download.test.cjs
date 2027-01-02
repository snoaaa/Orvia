"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const {
  classifyOfflineDownloadError,
  formatBytes,
  hasEnoughDiskSpace,
  isLocalCopyForVersion,
  isOfflineViewable,
  isStorageFullError,
  offlineFileName,
  planSpaceSync,
  progressFraction,
  reconcileOfflineSpaceRecord,
  requiredFreeBytes,
  summarizeDownloadable,
} = require("../src/utils/offline-download.ts");

const remote = (id, versionId, extra = {}) => ({
  documentId: id,
  spaceId: "s1",
  title: `Doc ${id}`,
  versionId,
  versionNo: 1,
  mimeType: "application/pdf",
  sizeBytes: 1000,
  ...extra,
});
const local = (id, versionId, extra = {}) => ({
  documentId: id,
  spaceId: "s1",
  title: `Doc ${id}`,
  versionId,
  versionNo: 1,
  mimeType: "application/pdf",
  sizeBytes: 1000,
  localUri: `file:///offline/${id}.pdf`,
  ...extra,
});

describe("summarizeDownloadable (#287)", () => {
  it("counts only what the viewer can open, so the size shown is the size downloaded", () => {
    const summary = summarizeDownloadable([
      remote("a", "v", { sizeBytes: 100 }),
      remote("b", "v", { mimeType: "image/png", sizeBytes: 50 }),
      remote("c", "v", { mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", sizeBytes: 9999 }),
      remote("d", "v", { sizeBytes: null }),
    ]);
    assert.deepEqual(summary, { documentCount: 3, totalBytes: 150, unknownSizeCount: 1 });
    assert.equal(isOfflineViewable("application/pdf"), true);
    assert.equal(isOfflineViewable("text/plain"), false);
  });
});

describe("formatBytes", () => {
  it("formats sizes for people", () => {
    assert.equal(formatBytes(0), "0 B");
    assert.equal(formatBytes(-5), "0 B");
    assert.equal(formatBytes(512), "512 B");
    assert.equal(formatBytes(1536), "1.50 KB");
    assert.equal(formatBytes(10 * 1024 * 1024), "10.0 MB");
    assert.equal(formatBytes(250 * 1024 * 1024), "250 MB");
    assert.equal(formatBytes(3 * 1024 ** 3), "3.00 GB");
  });

  it("uses the French units and decimal comma (#305)", () => {
    assert.equal(formatBytes(0, "fr"), "0 o");
    assert.equal(formatBytes(1536, "fr"), "1,50 Ko");
    assert.equal(formatBytes(250 * 1024 * 1024, "fr"), "250 Mo");
  });
});

describe("disk space check", () => {
  it("needs the files plus a safety margin", () => {
    assert.equal(requiredFreeBytes(0), 20 * 1024 * 1024);
    assert.ok(requiredFreeBytes(100 * 1024 * 1024) > 105 * 1024 * 1024);
    assert.equal(hasEnoughDiskSpace(100, 10 * 1024 * 1024), false);
    assert.equal(hasEnoughDiskSpace(100, 100 * 1024 * 1024), true);
    const need = requiredFreeBytes(1_000_000);
    assert.equal(hasEnoughDiskSpace(1_000_000, need), true);
    assert.equal(hasEnoughDiskSpace(1_000_000, need - 1), false);
  });
});

describe("progressFraction", () => {
  it("stays between 0 and 1 and is 0 without a total", () => {
    assert.equal(progressFraction(50, 200), 0.25);
    assert.equal(progressFraction(300, 200), 1);
    assert.equal(progressFraction(-1, 200), 0);
    assert.equal(progressFraction(10, 0), 0);
  });
});

describe("planSpaceSync", () => {
  it("downloads new and changed documents, keeps the up-to-date ones", () => {
    const plan = planSpaceSync(
      [remote("a", "v1"), remote("b", "v2"), remote("c", "v1")],
      [local("a", "v1"), local("b", "v1")],
    );
    assert.deepEqual(plan.toDownload.map((d) => d.documentId), ["b", "c"]);
    assert.deepEqual(plan.replaced.map((d) => d.documentId), ["b"]);
    assert.deepEqual(plan.gone, []);
    assert.equal(plan.upToDate, 1);
  });

  it("removes documents the user can no longer read or that are no longer available", () => {
    const plan = planSpaceSync([remote("a", "v1")], [local("a", "v1"), local("z", "v9")]);
    assert.deepEqual(plan.gone.map((d) => d.documentId), ["z"]);
    assert.deepEqual(plan.toDownload, []);
  });

  it("ignores documents the viewer cannot open", () => {
    const plan = planSpaceSync([remote("a", "v1", { mimeType: "text/plain" })], []);
    assert.deepEqual(plan.toDownload, []);
    assert.equal(plan.upToDate, 0);
  });

  it("an empty server answer removes everything stored", () => {
    const plan = planSpaceSync([], [local("a", "v1"), local("b", "v1")]);
    assert.equal(plan.gone.length, 2);
  });
});

describe("offlineFileName and isLocalCopyForVersion", () => {
  it("builds a safe unique name with the right extension", () => {
    assert.equal(offlineFileName("doc/1", "ver:2", "application/pdf"), "doc_1-ver_2.pdf");
    assert.equal(offlineFileName("d", "v", "image/png"), "d-v.png");
  });

  it("matches the stored version by id or number, any version for latest", () => {
    const stored = { versionId: "ver-1", versionNo: 3 };
    assert.equal(isLocalCopyForVersion(stored, undefined), true);
    assert.equal(isLocalCopyForVersion(stored, "latest"), true);
    assert.equal(isLocalCopyForVersion(stored, "ver-1"), true);
    assert.equal(isLocalCopyForVersion(stored, "3"), true);
    assert.equal(isLocalCopyForVersion(stored, "2"), false);
    assert.equal(isLocalCopyForVersion({ versionId: "x", versionNo: null }, "1"), false);
  });
});

describe("download errors", () => {
  it("recognizes a full phone whatever the wording", () => {
    assert.equal(isStorageFullError(new Error("write failed: ENOSPC (No space left on device)")), true);
    assert.equal(isStorageFullError(new Error("java.io.IOException: No space left on device")), true);
    assert.equal(isStorageFullError({ code: "ENOSPC" }), true);
    assert.equal(isStorageFullError(new Error("Network request failed")), false);
    assert.equal(isStorageFullError(null), false);
  });

  it("classifies failures for the screen, storage full first", () => {
    assert.equal(classifyOfflineDownloadError(new Error("ENOSPC")), "storage_full");
    assert.equal(classifyOfflineDownloadError({ status: 401 }), "unauthorized");
    assert.equal(classifyOfflineDownloadError({ status: 403 }), "forbidden");
    assert.equal(classifyOfflineDownloadError(new Error("Download failed with status 404")), "not_found");
    assert.equal(classifyOfflineDownloadError({ isNetworkError: true }), "network");
    assert.equal(classifyOfflineDownloadError(new Error("Network request failed")), "network");
    assert.equal(classifyOfflineDownloadError(new Error("Could not connect to the server.")), "network");
    assert.equal(classifyOfflineDownloadError(new Error("Connection reset by peer (ECONNREFUSED)")), "network");
    assert.equal(classifyOfflineDownloadError(new Error("SocketTimeoutException")), "network");
    assert.equal(classifyOfflineDownloadError(new Error("boom")), "unknown");
  });

  it("turns interrupted downloading records into paused when no run is active", () => {
    const downloading = { spaceId: "s1", state: "downloading" };
    assert.equal(reconcileOfflineSpaceRecord(downloading, false).state, "paused");
    assert.equal(reconcileOfflineSpaceRecord(downloading, true).state, "downloading");
    const ready = { spaceId: "s2", state: "ready" };
    assert.equal(reconcileOfflineSpaceRecord(ready, false), ready);
  });
});
