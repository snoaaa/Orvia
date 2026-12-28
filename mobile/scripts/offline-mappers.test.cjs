"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const {
  buildConversationDetail,
  canServeConversationListFromCache,
  conversationToRow,
  flattenConversationDetail,
  rowToCitation,
  rowToConversation,
  rowToSavedAnswer,
  rowToSpace,
  savedAnswerToRow,
  shouldEvictFromCache,
  shouldFallbackToCache,
  spaceToRow,
} = require("../src/utils/offline-mappers.ts");
const { createWriteQueue } = require("../src/utils/write-queue.ts");

const NOW = "2026-01-01T00:00:00.000Z";

const citation = (marker, extra = {}) => ({
  id: `ref-${marker}`,
  marker,
  documentId: "doc-1",
  versionId: "ver-1",
  documentName: "Handbook.pdf",
  versionNumber: 2,
  pageOrImageId: "page-3",
  excerpt: `Excerpt ${marker}`,
  zone: { x: 0.1, y: 0.2, width: 0.5, height: 0.1 },
  available: true,
  ...extra,
});

const detail = () => ({
  id: "conv-1",
  userId: "user-a",
  spaceId: "space-1",
  spaceName: "Rules",
  title: "Exam dates",
  createdAt: "2026-01-01T10:00:00.000Z",
  updatedAt: "2026-01-02T10:00:00.000Z",
  messages: [
    {
      id: "m2",
      conversationId: "conv-1",
      role: "assistant",
      content: "See [1] and [2].",
      status: "done",
      modelUsed: "default",
      citations: [citation(2, { available: false, unavailableReason: "removed", zone: null }), citation(1)],
      createdAt: "2026-01-01T10:00:02.000Z",
      updatedAt: "2026-01-01T10:00:03.000Z",
    },
    {
      id: "m1",
      conversationId: "conv-1",
      role: "user",
      content: "When are exams?",
      status: "done",
      createdAt: "2026-01-01T10:00:01.000Z",
    },
  ],
});

describe("space rows", () => {
  it("round-trips a space and scopes it to the user", () => {
    const row = spaceToRow({ id: "s1", name: "Rules", schoolId: "sc1", updatedAt: NOW }, "user-a", NOW);
    assert.equal(row.user_id, "user-a");
    assert.equal(row.sync_status, "synced");
    assert.equal(row.server_updated_at, NOW);
    const space = rowToSpace(row);
    assert.equal(space.id, "s1");
    assert.equal(space.schoolId, "sc1");
    assert.equal(space.description, null);
  });
});

describe("conversation detail mapping", () => {
  it("flattens messages and references with the owner id", () => {
    const flat = flattenConversationDetail(detail(), "user-a", NOW);
    assert.equal(flat.conversation.user_id, "user-a");
    assert.equal(flat.conversation.message_count, 2);
    assert.equal(flat.messages.length, 2);
    assert.equal(flat.references.length, 2);
    assert.ok(flat.references.every((r) => r.user_id === "user-a" && r.message_id === "m2"));
    assert.equal(flat.references.find((r) => r.marker === 2).zone_json, null);
  });

  it("rebuilds the same detail: messages oldest first, citations by marker", () => {
    const flat = flattenConversationDetail(detail(), "user-a", NOW);
    const rebuilt = buildConversationDetail(flat.conversation, flat.messages, flat.references);
    assert.deepEqual(
      rebuilt.messages.map((m) => m.id),
      ["m1", "m2"],
    );
    const answer = rebuilt.messages[1];
    assert.deepEqual(
      answer.citations.map((c) => c.marker),
      [1, 2],
    );
    assert.deepEqual(answer.citations[0].zone, { x: 0.1, y: 0.2, width: 0.5, height: 0.1 });
    assert.equal(answer.citations[1].available, false);
    assert.equal(answer.citations[1].unavailableReason, "removed");
    assert.equal(answer.citations[0].excerpt, "Excerpt 1");
    assert.equal(rebuilt.messages[0].citations, undefined);
    assert.equal(rebuilt.title, "Exam dates");
    assert.equal(rebuilt.updatedAt, "2026-01-02T10:00:00.000Z");
  });

  it("keeps notEnoughEvidence and ignores a corrupted zone", () => {
    const d = detail();
    d.messages[0].notEnoughEvidence = true;
    const flat = flattenConversationDetail(d, "user-a", NOW);
    flat.references.find((r) => r.marker === 1).zone_json = "{not json";
    const rebuilt = buildConversationDetail(flat.conversation, flat.messages, flat.references);
    assert.equal(rebuilt.messages[1].notEnoughEvidence, true);
    assert.equal(rebuilt.messages[1].citations.find((c) => c.marker === 1).zone, null);
  });

  it("drops an unknown unavailable reason", () => {
    const flat = flattenConversationDetail(detail(), "user-a", NOW);
    const ref = { ...flat.references[0], unavailable_reason: "weird" };
    assert.equal(rowToCitation(ref).unavailableReason, undefined);
  });

  it("uses the fallback timestamp when the server sent none", () => {
    const row = conversationToRow({ id: "c", userId: "u", spaceId: "s", title: "T" }, "u", NOW);
    assert.equal(row.updated_at, NOW);
    assert.equal(row.server_updated_at, null);
    assert.equal(rowToConversation(row).updatedAt, NOW);
  });
});

describe("saved answer rows", () => {
  it("round-trips the embedded message", () => {
    const answer = {
      id: "sa1",
      userId: "user-a",
      messageId: "m2",
      conversationId: "conv-1",
      conversationTitle: "Exam dates",
      message: detail().messages[0],
      createdAt: "2026-01-03T00:00:00.000Z",
      updatedAt: "2026-01-03T00:00:01.000Z",
    };
    const back = rowToSavedAnswer(savedAnswerToRow(answer, "user-a", NOW));
    assert.deepEqual(back, answer);
  });

  it("survives a corrupted message snapshot", () => {
    const row = savedAnswerToRow({ id: "sa", userId: "u", messageId: "m" }, "u", NOW);
    row.message_json = "oops";
    assert.equal(rowToSavedAnswer(row).message, undefined);
  });
});

describe("cache fallback rules", () => {
  it("falls back to the cache only when the network is unavailable", () => {
    assert.equal(shouldFallbackToCache({ code: "network" }), true);
    assert.equal(shouldFallbackToCache({ code: "timeout" }), true);
    for (const code of ["unauthorized", "forbidden", "not_found", "server", "aborted", "validation"]) {
      assert.equal(shouldFallbackToCache({ code }), false, code);
    }
    assert.equal(shouldFallbackToCache(new Error("boom")), false);
    assert.equal(shouldFallbackToCache(null), false);
  });

  it("evicts a conversation on 403 and 404 only", () => {
    assert.equal(shouldEvictFromCache({ code: "forbidden" }), true);
    assert.equal(shouldEvictFromCache({ code: "not_found" }), true);
    assert.equal(shouldEvictFromCache({ code: "unauthorized" }), false);
    assert.equal(shouldEvictFromCache({ code: "network" }), false);
  });
});

describe("canServeConversationListFromCache", () => {
  it("accepts only the plain first page, whatever the limit", () => {
    assert.equal(canServeConversationListFromCache({}), true);
    assert.equal(canServeConversationListFromCache({ page: 1 }), true);
    assert.equal(canServeConversationListFromCache({ page: 1, limit: 20 }), true);
    assert.equal(canServeConversationListFromCache({ page: 1, limit: 100 }), true);
  });

  it("rejects searches, space filters and later pages", () => {
    assert.equal(canServeConversationListFromCache({ q: "algebra" }), false);
    assert.equal(canServeConversationListFromCache({ spaceId: "s1" }), false);
    assert.equal(canServeConversationListFromCache({ page: 2 }), false);
    assert.equal(canServeConversationListFromCache({ q: "   " }), true);
  });
});

describe("createWriteQueue", () => {
  it("runs concurrent writes strictly one after another even after a rejection", async () => {
    const enqueue = createWriteQueue();
    const events = [];
    let releaseFirst;
    const firstGate = new Promise((resolve) => {
      releaseFirst = resolve;
    });

    const p1 = enqueue(async () => {
      events.push("start-1");
      await firstGate;
      events.push("fail-1");
      throw new Error("write-1 failed");
    });
    const p2 = enqueue(async () => {
      events.push("start-2");
      events.push("done-2");
      return "ok-2";
    });

    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(events, ["start-1"]);
    releaseFirst();

    await assert.rejects(p1, /write-1 failed/);
    assert.equal(await p2, "ok-2");
    assert.deepEqual(events, ["start-1", "fail-1", "start-2", "done-2"]);
  });
});
