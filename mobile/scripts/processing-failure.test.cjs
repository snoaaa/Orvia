"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const {
  canRetryProcessing,
  processingFailureDetail,
  processingFailureKind,
} = require("../src/utils/processing-failure.ts");
const { markQueuedAgain } = require("../src/utils/document-status.ts");

describe("processing failures (#275)", () => {
  it("tells what is wrong with the file from the code in the reason", () => {
    const cases = {
      "[RAG_PDF_ENCRYPTED] PDF is encrypted": "protected",
      "[RAG_PDF_CORRUPTED] Cannot open": "damaged",
      "Stage parse_ocr failed: RAG_IMAGE_CORRUPTED": "damaged",
      "[RAG_NO_EXTRACTABLE_TEXT] No text": "noText",
      "[RAG_UNSUPPORTED_DOCUMENT_FORMAT] x": "unsupported",
      "[RAG_DOCUMENT_SIZE_INVALID] x": "size",
      "[RAG_MALWARE_DETECTED] x": "infected",
      "[RAG_OBJECT_NOT_FOUND] x": "missing",
    };
    for (const [reason, kind] of Object.entries(cases)) {
      assert.equal(processingFailureKind(reason), kind, reason);
      assert.equal(canRetryProcessing(kind), false, reason);
    }
  });

  it("offers a retry for a problem of the service, and for any reason it does not know", () => {
    for (const reason of ["[RAG_INDEXING_TIMEOUT] x", "[RAG_NEW_CODE_2] x", "OCR failed", "constructor", "", null, undefined]) {
      assert.equal(processingFailureKind(reason), "temporary", String(reason));
    }
    assert.equal(canRetryProcessing("temporary"), true);
  });

  it("keeps the detail without its code", () => {
    assert.equal(processingFailureDetail("[RAG_INDEXING_TIMEOUT] Took too long"), "Took too long");
    assert.equal(processingFailureDetail("[RAG_V2_ERROR] Service restarted"), "Service restarted");
    assert.equal(processingFailureDetail("OCR failed"), "OCR failed");
    for (const nothing of ["[RAG_INTERNAL_ERROR] ", " ", null, undefined]) {
      assert.equal(processingFailureDetail(nothing), null);
    }
  });

  it("puts only the retried document back in the queue", () => {
    const failed = { id: "a", currentVersion: { id: "v", status: "error", statusError: "x", errorReason: "x" } };
    const other = { id: "b", currentVersion: { id: "w", status: "error", statusError: "y" } };
    const [a, b] = markQueuedAgain([failed, other], "a");
    assert.deepEqual(a.currentVersion, { id: "v", status: "pending", statusError: null, errorReason: null });
    assert.equal(b, other);
    assert.equal(failed.currentVersion.status, "error");
  });
});
