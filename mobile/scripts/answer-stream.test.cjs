"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const {
  createThrottledText,
  decideStreamFallback,
  parseAnswerStreamEvent,
} = require("../src/utils/answer-stream.ts");

const MESSAGE_ID = "11111111-1111-4111-8111-111111111111";

describe("parseAnswerStreamEvent (#259)", () => {
  it("parses start", () => {
    const event = parseAnswerStreamEvent({
      event: "start",
      data: JSON.stringify({ conversationId: "c1", messageId: MESSAGE_ID, userMessageId: "u1" }),
    });
    assert.deepEqual(event, {
      type: "start",
      conversationId: "c1",
      messageId: MESSAGE_ID,
      userMessageId: "u1",
    });
  });

  it("rejects a start without a message id", () => {
    assert.equal(parseAnswerStreamEvent({ event: "start", data: '{"conversationId":"c1"}' }), null);
  });

  it("parses delta", () => {
    assert.deepEqual(parseAnswerStreamEvent({ event: "delta", data: '{"index":3,"text":"Hel"}' }), {
      type: "delta",
      index: 3,
      text: "Hel",
    });
  });

  it("keeps an empty delta text and rejects a non-string one", () => {
    assert.equal(parseAnswerStreamEvent({ event: "delta", data: '{"index":0,"text":""}' })?.text, "");
    assert.equal(parseAnswerStreamEvent({ event: "delta", data: '{"index":0,"text":4}' }), null);
  });

  it("parses final with the message and replacedText", () => {
    const message = { id: MESSAGE_ID, role: "assistant", content: "Done [1].", status: "done", citations: [] };
    const event = parseAnswerStreamEvent({
      event: "final",
      data: JSON.stringify({ message, replacedText: true }),
    });
    assert.equal(event.type, "final");
    assert.equal(event.replacedText, true);
    assert.deepEqual(event.message, message);
  });

  it("rejects a final without a message", () => {
    assert.equal(parseAnswerStreamEvent({ event: "final", data: '{"replacedText":false}' }), null);
  });

  it("parses error with and without messageId", () => {
    const withId = parseAnswerStreamEvent({
      event: "error",
      data: JSON.stringify({ code: "RAG_TIMEOUT", message: "Too slow", retryable: true, messageId: MESSAGE_ID }),
    });
    assert.deepEqual(withId, {
      type: "error",
      code: "RAG_TIMEOUT",
      message: "Too slow",
      retryable: true,
      messageId: MESSAGE_ID,
    });
    const without = parseAnswerStreamEvent({
      event: "error",
      data: '{"code":"RAG_INTERNAL_ERROR","message":"Oops","retryable":false}',
    });
    assert.equal("messageId" in without, false);
    assert.equal(without.retryable, false);
  });

  it("ignores unknown events, malformed JSON and non-object payloads", () => {
    assert.equal(parseAnswerStreamEvent({ event: "metrics", data: "{}" }), null);
    assert.equal(parseAnswerStreamEvent({ event: "delta", data: "{not json" }), null);
    assert.equal(parseAnswerStreamEvent({ event: "delta", data: '"text"' }), null);
    assert.equal(parseAnswerStreamEvent({ event: "delta", data: "[1]" }), null);
  });
});

describe("decideStreamFallback (#259)", () => {
  it("does nothing when the client aborted", () => {
    assert.equal(decideStreamFallback({ started: true, messageId: MESSAGE_ID, reason: "aborted" }), "stop");
    assert.equal(decideStreamFallback({ started: false, messageId: null, reason: "aborted" }), "stop");
  });

  it("asks again the polling way when streaming is unsupported", () => {
    assert.equal(decideStreamFallback({ started: false, messageId: null, reason: "unsupported" }), "ask_and_poll");
  });

  it("asks again the polling way when the connection fails before start", () => {
    assert.equal(decideStreamFallback({ started: false, messageId: null, reason: "connection" }), "ask_and_poll");
  });

  it("falls back on a server or missing-route error before start", () => {
    for (const status of [404, 500, 502, 503]) {
      assert.equal(
        decideStreamFallback({ started: false, messageId: null, reason: "http_status", status }),
        "ask_and_poll",
        String(status),
      );
    }
  });

  it("shows the error when the server refused the question before start", () => {
    for (const status of [400, 401, 403, 422, 429]) {
      assert.equal(
        decideStreamFallback({ started: false, messageId: null, reason: "http_status", status }),
        "show_error",
        String(status),
      );
    }
  });

  it("polls the started message when the connection drops after start, never asking twice", () => {
    assert.equal(decideStreamFallback({ started: true, messageId: MESSAGE_ID, reason: "connection" }), "poll");
  });

  it("polls after start even when the platform stopped streaming mid-way", () => {
    assert.equal(decideStreamFallback({ started: true, messageId: MESSAGE_ID, reason: "unsupported" }), "poll");
  });

  it("shows the error for an error event, before or after start", () => {
    assert.equal(decideStreamFallback({ started: true, messageId: MESSAGE_ID, reason: "error_event" }), "show_error");
    assert.equal(decideStreamFallback({ started: false, messageId: null, reason: "error_event" }), "show_error");
  });

  it("shows the error when there is nothing to poll", () => {
    assert.equal(decideStreamFallback({ started: true, messageId: null, reason: "connection" }), "show_error");
  });
});

describe("createThrottledText (#259)", () => {
  function fakeTimers() {
    let nextId = 1;
    const pending = new Map();
    return {
      timers: {
        setTimeout: (callback, ms) => {
          const id = nextId++;
          pending.set(id, { callback, ms });
          return id;
        },
        clearTimeout: (id) => {
          pending.delete(id);
        },
      },
      pending,
      fire() {
        const entries = [...pending.entries()];
        pending.clear();
        for (const [, { callback }] of entries) callback();
      },
    };
  }

  it("batches several deltas into one update per interval", () => {
    const clock = fakeTimers();
    const updates = [];
    const buffer = createThrottledText((text) => updates.push(text), 50, clock.timers);

    buffer.append("Hel");
    buffer.append("lo ");
    buffer.append("world");
    assert.equal(clock.pending.size, 1);
    assert.deepEqual(updates, []);
    assert.equal([...clock.pending.values()][0].ms, 50);

    clock.fire();
    assert.deepEqual(updates, ["Hello world"]);

    buffer.append("!");
    clock.fire();
    assert.deepEqual(updates, ["Hello world", "Hello world!"]);
  });

  it("flush emits right away with everything received and clears the timer", () => {
    const clock = fakeTimers();
    const updates = [];
    const buffer = createThrottledText((text) => updates.push(text), 50, clock.timers);
    buffer.append("abc");
    buffer.flush();
    assert.deepEqual(updates, ["abc"]);
    assert.equal(clock.pending.size, 0);
  });

  it("cancel drops the timer without emitting", () => {
    const clock = fakeTimers();
    const updates = [];
    const buffer = createThrottledText((text) => updates.push(text), 50, clock.timers);
    buffer.append("abc");
    buffer.cancel();
    clock.fire();
    assert.deepEqual(updates, []);
    assert.equal(buffer.text, "abc");
  });

  it("ignores empty deltas", () => {
    const clock = fakeTimers();
    const buffer = createThrottledText(() => {}, 50, clock.timers);
    buffer.append("");
    assert.equal(clock.pending.size, 0);
  });
});
