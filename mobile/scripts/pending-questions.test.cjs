"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const {
  MAX_SEND_ATTEMPTS,
  canCancelQuestion,
  canRetryQuestion,
  classifySendFailure,
  nextQuestionToSend,
  reconcileOnStart,
  retryDelayMs,
  shouldPurge,
  visibleQuestions,
} = require("../src/utils/pending-questions.ts");

const row = (id, createdAt, extra = {}) => ({
  id,
  userId: "u1",
  conversationId: null,
  spaceId: "s1",
  spaceName: null,
  spaceIds: [],
  question: `question ${id}`,
  state: "queued",
  attempts: 0,
  lastError: null,
  serverMessageId: null,
  createdAt,
  updatedAt: createdAt,
  ...extra,
});

describe("sending order (#289)", () => {
  it("sends the oldest queued question first, one at a time", () => {
    const rows = [row("b", "2026-12-29T10:00:02Z"), row("a", "2026-12-29T10:00:01Z"), row("c", "2026-12-29T10:00:03Z")];
    assert.equal(nextQuestionToSend(rows, "u1").id, "a");
  });

  it("breaks a tie on the creation time with the id, so the order is stable", () => {
    const rows = [row("b", "2026-12-29T10:00:00Z"), row("a", "2026-12-29T10:00:00Z")];
    assert.equal(nextQuestionToSend(rows, "u1").id, "a");
  });

  it("waits while a question is being sent", () => {
    const rows = [row("a", "2026-12-29T10:00:01Z", { state: "sending" }), row("b", "2026-12-29T10:00:02Z")];
    assert.equal(nextQuestionToSend(rows, "u1"), null);
  });

  it("skips failed, sent and cancelled questions without blocking the ones after them", () => {
    const rows = [
      row("a", "2026-12-29T10:00:01Z", { state: "failed" }),
      row("b", "2026-12-29T10:00:02Z", { state: "sent" }),
      row("c", "2026-12-29T10:00:03Z", { state: "cancelled" }),
      row("d", "2026-12-29T10:00:04Z"),
    ];
    assert.equal(nextQuestionToSend(rows, "u1").id, "d");
  });

  it("never sends the questions of another user", () => {
    const rows = [row("a", "2026-12-29T10:00:01Z", { userId: "u2" })];
    assert.equal(nextQuestionToSend(rows, "u1"), null);
    assert.equal(nextQuestionToSend([], "u1"), null);
  });
});

describe("restart reconciliation (#289)", () => {
  it("puts a question left sending back to queued, keeping its id for the idempotency key", () => {
    const rows = [
      row("a", "2026-12-29T10:00:01Z", { state: "sending", attempts: 1 }),
      row("b", "2026-12-29T10:00:02Z"),
      row("c", "2026-12-29T10:00:03Z", { state: "sent" }),
    ];
    const fixed = reconcileOnStart(rows, "2026-12-29T11:00:00Z");
    assert.deepEqual(fixed.map((r) => [r.id, r.state]), [["a", "queued"]]);
    assert.equal(fixed[0].attempts, 1);
    assert.equal(fixed[0].updatedAt, "2026-12-29T11:00:00Z");
  });

  it("leaves nothing to fix when no question was being sent", () => {
    assert.deepEqual(reconcileOnStart([row("a", "2026-12-29T10:00:01Z")], "now"), []);
  });
});

describe("cancel and retry (#289)", () => {
  it("cancels before the request and after a failure, never while sending or after it was sent", () => {
    assert.equal(canCancelQuestion({ state: "queued" }), true);
    assert.equal(canCancelQuestion({ state: "failed" }), true);
    assert.equal(canCancelQuestion({ state: "sending" }), false);
    assert.equal(canCancelQuestion({ state: "sent" }), false);
    assert.equal(canCancelQuestion({ state: "cancelled" }), false);
  });

  it("offers retry for failed questions only", () => {
    assert.equal(canRetryQuestion({ state: "failed" }), true);
    assert.equal(canRetryQuestion({ state: "queued" }), false);
  });
});

describe("what the chat shows (#289)", () => {
  it("shows queued, sending and failed questions of the conversation in the order they were asked", () => {
    const rows = [
      row("c", "2026-12-29T10:00:03Z", { conversationId: "conv-1", state: "failed" }),
      row("a", "2026-12-29T10:00:01Z", { conversationId: "conv-1", state: "sending" }),
      row("b", "2026-12-29T10:00:02Z", { conversationId: "conv-1" }),
      row("d", "2026-12-29T10:00:04Z", { conversationId: "conv-1", state: "sent" }),
      row("e", "2026-12-29T10:00:05Z", { conversationId: "conv-2" }),
      row("f", "2026-12-29T10:00:06Z"),
    ];
    assert.deepEqual(visibleQuestions(rows, "conv-1").map((r) => r.id), ["a", "b", "c"]);
    assert.deepEqual(visibleQuestions(rows, null).map((r) => r.id), ["f"]);
  });

  it("keeps showing a question asked from the new-conversation screen after its conversation was created", () => {
    const rows = [
      row("a", "2026-12-29T10:00:01Z", { conversationId: "conv-new", state: "sending" }),
      row("b", "2026-12-29T10:00:02Z", { conversationId: "conv-other" }),
    ];
    assert.deepEqual(visibleQuestions(rows, null, new Set(["a"])).map((r) => r.id), ["a"]);
    assert.deepEqual(visibleQuestions(rows, null).map((r) => r.id), []);
    // Once the chat shows that conversation, it is found by its id.
    assert.deepEqual(visibleQuestions(rows, "conv-new").map((r) => r.id), ["a"]);
  });
});

describe("send failures (#289)", () => {
  it("waits for the network after a network error or a timeout, without counting against the question", () => {
    assert.equal(classifySendFailure({ code: "network" }, 1), "wait_for_network");
    assert.equal(classifySendFailure({ code: "timeout" }, 5), "wait_for_network");
  });

  it("stops the whole queue when the session is not valid", () => {
    assert.equal(classifySendFailure({ code: "unauthorized", status: 401 }, 1), "stop_session");
    assert.equal(classifySendFailure({ code: "forbidden", status: 403 }, 1), "stop_session");
  });

  it("marks questions the API refuses as failed", () => {
    assert.equal(classifySendFailure({ code: "validation", status: 400 }, 1), "fail");
    assert.equal(classifySendFailure({ code: "not_found", status: 404 }, 1), "fail");
  });

  it("retries on server trouble until the attempts run out", () => {
    assert.equal(classifySendFailure({ code: "server", status: 503 }, 1), "retry_later");
    assert.equal(classifySendFailure({ code: "server", status: 429 }, MAX_SEND_ATTEMPTS - 1), "retry_later");
    assert.equal(classifySendFailure({ code: "server", status: 500 }, MAX_SEND_ATTEMPTS), "fail");
  });

  it("backs off 5, 15, 45 then 120 seconds", () => {
    assert.deepEqual([1, 2, 3, 4, 9].map(retryDelayMs), [5000, 15000, 45000, 120000, 120000]);
  });
});

describe("clean up (#289)", () => {
  const nowMs = Date.parse("2026-12-30T12:00:00Z");
  it("purges sent and cancelled rows after a day, and nothing else", () => {
    const old = "2026-12-29T10:00:00Z";
    assert.equal(shouldPurge(row("a", old, { state: "sent", updatedAt: old }), nowMs), true);
    assert.equal(shouldPurge(row("b", old, { state: "cancelled", updatedAt: old }), nowMs), true);
    assert.equal(shouldPurge(row("c", old, { state: "queued", updatedAt: old }), nowMs), false);
    assert.equal(shouldPurge(row("d", old, { state: "failed", updatedAt: old }), nowMs), false);
    assert.equal(shouldPurge(row("e", "2026-12-30T11:00:00Z", { state: "sent", updatedAt: "2026-12-30T11:00:00Z" }), nowMs), false);
  });
});
