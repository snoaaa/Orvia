"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const { createSseParser } = require("../src/utils/sse-parser.ts");

function parseAll(chunks) {
  const parser = createSseParser();
  return chunks.flatMap((chunk) => parser.push(chunk).events);
}

describe("createSseParser (#259)", () => {
  it("parses a named event with JSON data", () => {
    const events = parseAll(['event: delta\ndata: {"index":0,"text":"Hi"}\n\n']);
    assert.deepEqual(events, [{ event: "delta", data: '{"index":0,"text":"Hi"}' }]);
  });

  it("defaults the event name to message", () => {
    assert.deepEqual(parseAll(["data: x\n\n"]), [{ event: "message", data: "x" }]);
  });

  it("handles events split at any byte boundary", () => {
    const raw = 'event: start\ndata: {"a":1}\n\nevent: delta\ndata: {"b":2}\n\n';
    for (let cut = 1; cut < raw.length; cut++) {
      const events = parseAll([raw.slice(0, cut), raw.slice(cut)]);
      assert.deepEqual(
        events,
        [
          { event: "start", data: '{"a":1}' },
          { event: "delta", data: '{"b":2}' },
        ],
        `split at ${cut}`,
      );
    }
  });

  it("handles one character per chunk", () => {
    const raw = "event: final\r\ndata: ok\r\n\r\n";
    assert.deepEqual(parseAll([...raw]), [{ event: "final", data: "ok" }]);
  });

  it("accepts CRLF, CR and LF line endings", () => {
    assert.deepEqual(parseAll(["event: a\r\ndata: 1\r\n\r\n"]), [{ event: "a", data: "1" }]);
    // A CR at the very end of the input is held back (it could start a CRLF), so a comment follows it here.
    assert.deepEqual(parseAll(["event: a\rdata: 1\r\r", ": next\n"]), [{ event: "a", data: "1" }]);
    assert.deepEqual(parseAll(["event: a\ndata: 1\n\n"]), [{ event: "a", data: "1" }]);
  });

  it("waits for the next chunk when a CR ends the chunk (it may be half of a CRLF)", () => {
    const parser = createSseParser();
    assert.deepEqual(parser.push("data: 1\r\n\r").events, []);
    assert.deepEqual(parser.push("\n").events, [{ event: "message", data: "1" }]);
  });

  it("ignores comments, including keep-alives, but reports them as activity", () => {
    const parser = createSseParser();
    const result = parser.push(": keep-alive\n\n");
    assert.deepEqual(result.events, []);
    assert.equal(result.sawActivity, true);
    assert.equal(parser.push("").sawActivity, false);
  });

  it("does not let a comment end the event it sits inside", () => {
    assert.deepEqual(parseAll(["event: a\n: ping\ndata: 1\n\n"]), [{ event: "a", data: "1" }]);
  });

  it("joins multi-line data with a newline", () => {
    assert.deepEqual(parseAll(["data: line one\ndata: line two\ndata:\ndata: last\n\n"]), [
      { event: "message", data: "line one\nline two\n\nlast" },
    ]);
  });

  it("strips only one space after the colon and accepts none", () => {
    assert.deepEqual(parseAll(["data:  two\n\n"]), [{ event: "message", data: " two" }]);
    assert.deepEqual(parseAll(["data:none\n\n"]), [{ event: "message", data: "none" }]);
  });

  it("keeps colons inside the value", () => {
    assert.deepEqual(parseAll(['data: {"t":"12:30"}\n\n']), [{ event: "message", data: '{"t":"12:30"}' }]);
  });

  it("does not dispatch an event without data, and resets the event name", () => {
    assert.deepEqual(parseAll(["event: ghost\n\ndata: x\n\n"]), [{ event: "message", data: "x" }]);
  });

  it("never dispatches an event cut off before its blank line", () => {
    assert.deepEqual(parseAll(['event: final\ndata: {"truncated']), []);
  });

  it("keeps the last id and ignores retry and unknown fields", () => {
    assert.deepEqual(parseAll(["id: 7\nretry: 100\nfoo: bar\ndata: x\n\n"]), [
      { event: "message", data: "x", id: "7" },
    ]);
  });

  it("drops a leading byte order mark", () => {
    assert.deepEqual(parseAll(["﻿data: x\n\n"]), [{ event: "message", data: "x" }]);
  });

  it("parses several events delivered in one chunk", () => {
    const events = parseAll(["event: a\ndata: 1\n\nevent: b\ndata: 2\n\n"]);
    assert.deepEqual(
      events.map((e) => e.event),
      ["a", "b"],
    );
  });
});
