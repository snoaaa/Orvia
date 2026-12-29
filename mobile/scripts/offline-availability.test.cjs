"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const {
  answerOfflineStatus,
  buildDownloadedVersions,
  isReferenceAvailableOffline,
} = require("../src/utils/offline-availability.ts");

const downloaded = buildDownloadedVersions([
  { documentId: "doc-a", versionId: "v2" },
  { documentId: "doc-b", versionId: "v1" },
]);
const ref = (documentId, versionId, extra = {}) => ({ documentId, versionId, ...extra });

describe("reference availability offline (#290)", () => {
  it("is available only for the exact downloaded version", () => {
    assert.equal(isReferenceAvailableOffline(ref("doc-a", "v2"), downloaded), true);
    assert.equal(isReferenceAvailableOffline(ref("doc-a", "v1"), downloaded), false, "older version cited");
    assert.equal(isReferenceAvailableOffline(ref("doc-a", "v3"), downloaded), false, "newer version cited");
  });

  it("is never available when the document is not downloaded", () => {
    assert.equal(isReferenceAvailableOffline(ref("doc-z", "v1"), downloaded), false);
    assert.equal(isReferenceAvailableOffline(ref("doc-a", "v2"), new Map()), false);
  });

  it("is not available when the server marks the source unavailable", () => {
    assert.equal(isReferenceAvailableOffline(ref("doc-a", "v2", { available: false }), downloaded), false);
    assert.equal(isReferenceAvailableOffline(ref("doc-a", "v2", { available: true }), downloaded), true);
  });

  it("ignores references without ids", () => {
    assert.equal(isReferenceAvailableOffline(ref("", "v2"), downloaded), false);
    assert.equal(isReferenceAvailableOffline(ref("doc-a", ""), downloaded), false);
  });
});

describe("answer availability offline (#290)", () => {
  it("is available only when every reference is downloaded", () => {
    assert.equal(answerOfflineStatus([ref("doc-a", "v2"), ref("doc-b", "v1")], downloaded), "available");
  });

  it("is never labelled available when one source is not downloaded", () => {
    assert.equal(answerOfflineStatus([ref("doc-a", "v2"), ref("doc-z", "v1")], downloaded), "partial");
    assert.equal(answerOfflineStatus([ref("doc-a", "v2"), ref("doc-b", "v9")], downloaded), "partial");
    assert.equal(answerOfflineStatus([ref("doc-a", "v2"), ref("doc-b", "v1", { available: false })], downloaded), "partial");
  });

  it("is unavailable when no source is downloaded", () => {
    assert.equal(answerOfflineStatus([ref("doc-z", "v1")], downloaded), "unavailable");
    assert.equal(answerOfflineStatus([ref("doc-a", "v2")], new Map()), "unavailable");
  });

  it("makes no claim about sources for an answer without references", () => {
    assert.equal(answerOfflineStatus([], downloaded), "no_references");
    assert.equal(answerOfflineStatus([], new Map()), "no_references");
  });
});
