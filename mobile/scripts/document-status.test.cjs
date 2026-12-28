"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const {
  MAX_POLLS,
  POLL_INTERVAL_MS,
  POLL_MAX_DURATION_MS,
  hasProcessingDocuments,
  isAutoRefreshPaused,
  isFinalProcessingState,
  mergePolledDocuments,
  shouldPoll,
} = require("../src/utils/document-status.ts");

const base = {
  canSeeStatus: true,
  isFocused: true,
  isAppActive: true,
  hasProcessing: true,
  stopped: false,
  pollsDone: 0,
};

describe("processing status helpers (#138)", () => {
  it("knows which states are final", () => {
    assert.equal(isFinalProcessingState("available"), true);
    assert.equal(isFinalProcessingState("error"), true);
    for (const s of ["pending", "ocr", "segmentation", "indexing"]) {
      assert.equal(isFinalProcessingState(s), false, s);
    }
  });

  it("detects documents still being processed", () => {
    const doc = (status) => ({ currentVersion: status ? { status } : null });
    assert.equal(hasProcessingDocuments([]), false);
    assert.equal(hasProcessingDocuments([doc("available"), doc("error")]), false);
    assert.equal(hasProcessingDocuments([doc("available"), doc("ocr")]), true);
    assert.equal(hasProcessingDocuments([doc(null)]), false);
  });

  it("budget is 5 minutes of 4 s ticks", () => {
    assert.equal(POLL_INTERVAL_MS, 4_000);
    assert.equal(POLL_MAX_DURATION_MS, 300_000);
    assert.equal(MAX_POLLS, 75);
  });

  it("polls while a manager's document is processing", () => {
    assert.equal(shouldPoll(base), true);
    assert.equal(shouldPoll({ ...base, pollsDone: MAX_POLLS - 1 }), true);
  });

  it("never polls readers", () => {
    assert.equal(shouldPoll({ ...base, canSeeStatus: false }), false);
    assert.equal(isAutoRefreshPaused({ ...base, canSeeStatus: false, stopped: true }), false);
  });

  it("stops when everything is final, unfocused, in background, stopped or out of budget", () => {
    assert.equal(shouldPoll({ ...base, hasProcessing: false }), false);
    assert.equal(shouldPoll({ ...base, isFocused: false }), false);
    assert.equal(shouldPoll({ ...base, isAppActive: false }), false);
    assert.equal(shouldPoll({ ...base, stopped: true }), false);
    assert.equal(shouldPoll({ ...base, pollsDone: MAX_POLLS }), false);
  });

  it("reports 'paused' only when polling gave up while documents are processing", () => {
    assert.equal(isAutoRefreshPaused(base), false);
    assert.equal(isAutoRefreshPaused({ ...base, pollsDone: MAX_POLLS }), true);
    assert.equal(isAutoRefreshPaused({ ...base, stopped: true }), true);
    assert.equal(isAutoRefreshPaused({ ...base, stopped: true, hasProcessing: false }), false);
    // waiting for focus / foreground is not "paused"
    assert.equal(isAutoRefreshPaused({ ...base, isFocused: false }), false);
  });

  it("drops deleted documents within the polled window while keeping unloaded-tail rows", () => {
    const doc = (id) => ({ id });
    assert.deepEqual(
      mergePolledDocuments([doc("a"), doc("deleted"), doc("c")], [doc("a"), doc("c")], 20),
      [doc("a"), doc("c")],
    );
    assert.deepEqual(
      mergePolledDocuments(
        [doc("a"), doc("b"), doc("c"), doc("tail")],
        [doc("new"), doc("a"), doc("c")],
        3,
      ),
      [doc("new"), doc("a"), doc("c"), doc("tail")],
    );
  });
});
