"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const {
  SYNC_CHANGES_PATH,
  SYNC_FEED_MAX_PAGES,
  buildSyncChangesPath,
  countSyncRemovals,
  hasAccessChange,
  isSyncRemoval,
  planSyncRemovals,
  runSyncFeed,
  shouldResetSyncData,
  syncCursorKey,
} = require("../src/utils/sync-feed.ts");

const upsert = (entityType, entityId) => ({
  entityType,
  entityId,
  operation: "upsert",
  data: { id: entityId, name: "Kept" },
});
const remove = (entityType, entityId) => ({
  entityType,
  entityId,
  operation: "delete",
  data: null,
});

describe("sync feed paths and cursor keys (#291)", () => {
  it("builds the changes path with and without a cursor", () => {
    assert.equal(buildSyncChangesPath(), SYNC_CHANGES_PATH);
    assert.equal(buildSyncChangesPath(null), SYNC_CHANGES_PATH);
    assert.equal(buildSyncChangesPath(""), SYNC_CHANGES_PATH);
    assert.equal(buildSyncChangesPath("  "), SYNC_CHANGES_PATH);
    assert.equal(buildSyncChangesPath("abc"), `${SYNC_CHANGES_PATH}?cursor=abc`);
    assert.equal(buildSyncChangesPath("  abc  "), `${SYNC_CHANGES_PATH}?cursor=abc`);
    assert.equal(buildSyncChangesPath("a b/c?d=e&f"), `${SYNC_CHANGES_PATH}?cursor=a%20b%2Fc%3Fd%3De%26f`);
  });

  it("scopes the saved cursor to the signed-in user", () => {
    assert.equal(syncCursorKey("user-a"), "sync_feed_cursor:user-a");
    assert.equal(syncCursorKey("user-a").includes("user-a"), true);
    assert.notEqual(syncCursorKey("user-a"), syncCursorKey("user-b"));
  });

  it("only treats a reset page as a reset", () => {
    assert.equal(shouldResetSyncData({ reset: true }), true);
    assert.equal(shouldResetSyncData({ reset: false }), false);
    assert.equal(shouldResetSyncData({}), false);
    assert.equal(shouldResetSyncData(null), false);
  });
});

describe("sync removal rules (#291)", () => {
  it("removes deletes of every stored entity type, grouped by table", () => {
    const plan = planSyncRemovals([
      remove("space", "space-1"),
      remove("document", "doc-1"),
      remove("conversation", "conv-1"),
      remove("message", "msg-1"),
      remove("saved_answer", "saved-1"),
    ]);
    assert.deepEqual(plan, {
      spaces: ["space-1"],
      documents: ["doc-1"],
      conversations: ["conv-1"],
      messages: ["msg-1"],
      savedAnswers: ["saved-1"],
    });
    assert.equal(countSyncRemovals(plan), 5);
  });

  it("never removes upserts that still carry content", () => {
    const plan = planSyncRemovals([
      upsert("space", "space-1"),
      upsert("document", "doc-1"),
      upsert("conversation", "conv-1"),
      upsert("message", "msg-1"),
      upsert("saved_answer", "saved-1"),
    ]);
    assert.deepEqual(plan, {
      spaces: [],
      documents: [],
      conversations: [],
      messages: [],
      savedAnswers: [],
    });
    assert.equal(countSyncRemovals(plan), 0);
  });

  it("treats an item without content as lost, like a delete", () => {
    assert.equal(isSyncRemoval({ entityType: "document", entityId: "doc-1", operation: "upsert", data: null }), true);
    assert.equal(isSyncRemoval({ entityType: "document", entityId: "doc-1", operation: "upsert" }), true);
    assert.equal(isSyncRemoval({ entityType: "document", entityId: "doc-1", operation: "DELETE", data: {} }), true);
    assert.equal(isSyncRemoval(upsert("document", "doc-1")), false);
    assert.equal(isSyncRemoval(null), false);
    const plan = planSyncRemovals([
      { entityType: "document", entityId: "doc-lost", operation: "upsert", data: null },
      { entityType: "message", entityId: "msg-lost", operation: "upsert" },
    ]);
    assert.deepEqual(plan.documents, ["doc-lost"]);
    assert.deepEqual(plan.messages, ["msg-lost"]);
  });

  it("deduplicates ids and trims them", () => {
    const plan = planSyncRemovals([
      remove("document", "doc-1"),
      remove("document", " doc-1 "),
      remove("space", "space-1"),
      remove("space", "space-1"),
    ]);
    assert.deepEqual(plan.documents, ["doc-1"]);
    assert.deepEqual(plan.spaces, ["space-1"]);
  });

  it("ignores access items, unknown entity types and items without an id", () => {
    const plan = planSyncRemovals([
      remove("access", "user-1"),
      remove("unknown_type", "x-1"),
      remove("document", ""),
      remove("document", "   "),
      remove("document", null),
      { entityType: "document", operation: "delete", data: null },
      null,
      undefined,
    ]);
    assert.equal(countSyncRemovals(plan), 0);
  });

  it("detects live access snapshots without treating them as content removals", () => {
    assert.equal(hasAccessChange([upsert("access", "user-1")]), true);
    assert.equal(hasAccessChange([upsert("document", "doc-1")]), false);
    assert.equal(hasAccessChange([remove("access", "user-1")]), false);
    assert.equal(hasAccessChange(null), false);
  });

  it("accepts a missing changes array", () => {
    assert.equal(countSyncRemovals(planSyncRemovals(undefined)), 0);
    assert.equal(countSyncRemovals(planSyncRemovals(null)), 0);
  });
});

function harness(pages, options = {}) {
  const calls = [];
  const savedCursors = [];
  const applied = [];
  let cleared = 0;
  let reads = 0;
  const controller = options.signal ? null : undefined;
  const deps = {
    fetchPage: async (cursor) => {
      calls.push(cursor);
      const next = pages.shift();
      if (!next) throw new Error("no more pages in test");
      if (options.failOnCall === calls.length) throw new Error("network down");
      return next;
    },
    readCursor: async () => {
      reads += 1;
      return Object.prototype.hasOwnProperty.call(options, "savedCursor") ? options.savedCursor : null;
    },
    saveCursor: async (cursor) => {
      savedCursors.push(cursor);
    },
    applyRemovals: async (removals) => {
      applied.push(removals);
      if (options.failRemovals) throw new Error("storage down");
    },
    clearSyncedData: async () => {
      cleared += 1;
      if (options.failClear) throw new Error("storage down");
    },
    isActive: options.isActive,
    signal: options.signal ?? controller,
  };
  return {
    deps,
    calls,
    savedCursors,
    applied,
    get cleared() {
      return cleared;
    },
    get reads() {
      return reads;
    },
  };
}

describe("sync feed pass rules (#291)", () => {
  it("applies the removals of a page before saving its cursor, then stops", async () => {
    const order = [];
    const h = harness([{ changes: [remove("document", "doc-1")], nextCursor: "c1", hasMore: false }]);
    h.deps.applyRemovals = async () => {
      order.push("apply");
    };
    h.deps.saveCursor = async () => {
      order.push("cursor");
    };
    const result = await runSyncFeed(h.deps);
    assert.deepEqual(result, { pages: 1, removals: 1, reset: false, accessChanged: false });
    assert.deepEqual(order, ["apply", "cursor"]);
    assert.deepEqual(h.calls, [null]);
  });

  it("follows hasMore with the next cursor and applies every page", async () => {
    const h = harness([
      { changes: [remove("space", "space-1")], nextCursor: "c1", hasMore: true },
      { changes: [remove("document", "doc-1"), upsert("conversation", "conv-1")], nextCursor: "c2", hasMore: false },
    ]);
    const result = await runSyncFeed(h.deps);
    assert.deepEqual(result, { pages: 2, removals: 2, reset: false, accessChanged: false });
    assert.deepEqual(h.calls, [null, "c1"]);
    assert.deepEqual(h.savedCursors, ["c1", "c2"]);
    assert.equal(h.applied.length, 2);
  });

  it("resumes from the saved cursor and replays a page whose removals failed", async () => {
    // First pass: page 1 succeeds, page 2 fails before its removals/cursor.
    const first = harness(
      [
        { changes: [remove("document", "doc-1")], nextCursor: "c1", hasMore: true },
        { changes: [remove("conversation", "conv-1")], nextCursor: "c2", hasMore: false },
      ],
      { savedCursor: "c0", failOnCall: 2 },
    );
    await assert.rejects(() => runSyncFeed(first.deps), /network down/);
    assert.deepEqual(first.savedCursors, ["c1"]); // c2 was never saved

    // Second pass: starts from c1 (not from scratch), gets the failed page again.
    const second = harness(
      [{ changes: [remove("conversation", "conv-1")], nextCursor: "c2", hasMore: false }],
      { savedCursor: "c1" },
    );
    const result = await runSyncFeed(second.deps);
    assert.deepEqual(second.calls, ["c1"]);
    assert.deepEqual(result, { pages: 1, removals: 1, reset: false, accessChanged: false });
    assert.deepEqual(second.savedCursors, ["c2"]);
  });

  it("does not save the cursor when a removal fails, so the page is replayed", async () => {
    const h = harness(
      [{ changes: [remove("document", "doc-1")], nextCursor: "c1", hasMore: false }],
      { failRemovals: true },
    );
    await assert.rejects(() => runSyncFeed(h.deps), /storage down/);
    assert.deepEqual(h.savedCursors, []);
  });

  it("empties the synced data before applying a reset page", async () => {
    const order = [];
    const h = harness([{ changes: [remove("document", "doc-1")], nextCursor: "c1", hasMore: false, reset: true }]);
    h.deps.clearSyncedData = async () => {
      order.push("clear");
    };
    h.deps.applyRemovals = async () => {
      order.push("apply");
    };
    h.deps.saveCursor = async () => {
      order.push("cursor");
    };
    const result = await runSyncFeed(h.deps);
    assert.deepEqual(result, { pages: 1, removals: 1, reset: true, accessChanged: false });
    assert.deepEqual(order, ["clear", "apply", "cursor"]);
  });

  it("saves nothing and rethrows when clearing on reset fails", async () => {
    const h = harness(
      [{ changes: [remove("document", "doc-1")], nextCursor: "c1", hasMore: false, reset: true }],
      { failClear: true },
    );
    await assert.rejects(() => runSyncFeed(h.deps), /storage down/);
    assert.deepEqual(h.savedCursors, []);
    assert.equal(h.applied.length, 0);
  });

  it("only moves the cursor on upsert-only pages, and flags access changes", async () => {
    const h = harness([{ changes: [upsert("document", "doc-1"), upsert("access", "u1")], nextCursor: "c1", hasMore: false }]);
    const result = await runSyncFeed(h.deps);
    assert.deepEqual(result, { pages: 1, removals: 0, reset: false, accessChanged: true });
    assert.equal(h.applied.length, 0);
    assert.deepEqual(h.savedCursors, ["c1"]);
  });

  it("stops without fetching, applying or saving once the user is no longer active or aborted", async () => {
    const h = harness(
      [{ changes: [remove("document", "doc-1")], nextCursor: "c1", hasMore: true }],
      { isActive: () => false },
    );
    const result = await runSyncFeed(h.deps);
    assert.deepEqual(result, { pages: 0, removals: 0, reset: false, accessChanged: false });
    assert.equal(h.calls.length, 0);
    assert.equal(h.reads, 0);

    const ac = new AbortController();
    ac.abort();
    const aborted = harness([{ changes: [remove("document", "doc-1")], nextCursor: "c1", hasMore: false }], {
      signal: ac.signal,
    });
    const abortedResult = await runSyncFeed(aborted.deps);
    assert.deepEqual(abortedResult, { pages: 0, removals: 0, reset: false, accessChanged: false });
    assert.equal(aborted.calls.length, 0);
  });

  it("stops mid-pass when the account signs out during a page", async () => {
    let active = true;
    const h = harness(
      [
        { changes: [remove("document", "doc-1")], nextCursor: "c1", hasMore: true },
        { changes: [remove("document", "doc-2")], nextCursor: "c2", hasMore: false },
      ],
      { isActive: () => active },
    );
    const originalApply = h.deps.applyRemovals;
    h.deps.applyRemovals = async (removals) => {
      await originalApply(removals);
      active = false;
    };
    const result = await runSyncFeed(h.deps);
    assert.equal(result.removals, 1);
    assert.equal(h.calls.length, 1);
    assert.deepEqual(h.savedCursors, []); // cursor not saved after sign-out
    assert.equal(h.applied.length, 1);
  });

  it("stops when the server claims hasMore without a new cursor, and caps the page count", async () => {
    const stuck = harness([{ changes: [], nextCursor: "", hasMore: true }]);
    const stuckResult = await runSyncFeed(stuck.deps);
    assert.equal(stuckResult.pages, 1);

    const same = harness([{ changes: [], nextCursor: "same", hasMore: true }], { savedCursor: "same" });
    const sameResult = await runSyncFeed(same.deps);
    assert.equal(sameResult.pages, 1);
    assert.equal(same.calls.length, 1);

    let n = 0;
    const many = harness([]);
    many.deps.fetchPage = async () => {
      n += 1;
      return { changes: [], nextCursor: `c${n}`, hasMore: true };
    };
    const manyResult = await runSyncFeed(many.deps);
    assert.equal(manyResult.pages, SYNC_FEED_MAX_PAGES);
  });
});
