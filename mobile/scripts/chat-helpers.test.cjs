"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const {
  ChatServiceError,
  QUESTION_MAX_LENGTH,
  QUESTION_MAX_SPACES,
  buildAllSpacesFilter,
  isTerminalGenerationStatus,
  mapChatApiError,
  normalizeQuestionInput,
  normalizeSpaceIds,
} = require("../src/utils/chat-helpers.ts");

function fakeApiError(message, opts = {}) {
  const err = new Error(message);
  err.name = "ApiError";
  err.status = opts.status ?? 0;
  err.isNetworkError = Boolean(opts.isNetworkError);
  err.code = opts.code;
  return err;
}

describe("normalizeQuestionInput", () => {
  it("trims whitespace and clamps to QUESTION_MAX_LENGTH", () => {
    assert.equal(normalizeQuestionInput("   hello world  "), "hello world");
    assert.equal(normalizeQuestionInput("   "), "");
    const tooLong = "a".repeat(QUESTION_MAX_LENGTH + 250);
    assert.equal(normalizeQuestionInput(tooLong).length, QUESTION_MAX_LENGTH);
  });
});

describe("normalizeSpaceIds and buildAllSpacesFilter", () => {
  it("lowercases, deduplicates, and caps spaceIds to QUESTION_MAX_SPACES", () => {
    assert.equal(normalizeSpaceIds([]), undefined);
    assert.deepEqual(
      normalizeSpaceIds(["  AAA ", "aaa", "BBB", ""]),
      ["aaa", "bbb"],
    );

    const many = Array.from({ length: QUESTION_MAX_SPACES + 5 }, (_, i) => `space-${i}`);
    assert.equal(normalizeSpaceIds(many).length, QUESTION_MAX_SPACES);
  });

  it("uses selectedSpaceId when provided and spreads multi-space filter up to QUESTION_MAX_SPACES", () => {
    assert.deepEqual(
      buildAllSpacesFilter("SPACE-1", ["space-1", "space-2"]),
      ["space-1"],
    );
    assert.deepEqual(
      buildAllSpacesFilter(null, ["SPACE-1", "space-2"]),
      ["space-1", "space-2"],
    );
    assert.equal(buildAllSpacesFilter(null, ["space-1"]), undefined);
    const eleven = Array.from({ length: 11 }, (_, i) => `space-${i}`);
    assert.equal(buildAllSpacesFilter(null, eleven).length, QUESTION_MAX_SPACES);
  });
});

describe("mapChatApiError", () => {
  it("maps ApiError statuses and network/timeout codes cleanly", () => {
    assert.equal(
      mapChatApiError(fakeApiError("Unauthorized", { status: 401 })).code,
      "unauthorized",
    );
    assert.equal(
      mapChatApiError(fakeApiError("Forbidden", { status: 403 })).code,
      "forbidden",
    );
    assert.equal(
      mapChatApiError(fakeApiError("Missing", { status: 404 })).code,
      "not_found",
    );
    assert.equal(
      mapChatApiError(fakeApiError("Bad input", { status: 400 })).code,
      "validation",
    );
    assert.equal(
      mapChatApiError(fakeApiError("Timeout", { isNetworkError: true, code: "TIMEOUT" })).code,
      "timeout",
    );
    assert.equal(
      mapChatApiError(fakeApiError("Aborted", { code: "ABORTED" })).code,
      "aborted",
    );
    assert.equal(
      mapChatApiError(fakeApiError("Offline", { isNetworkError: true, status: 0 })).code,
      "network",
    );
    assert.equal(
      mapChatApiError(fakeApiError("Oops", { status: 503 })).code,
      "server",
    );
  });

  it("preserves ChatServiceError instances and AbortError", () => {
    const existing = new ChatServiceError("generation_failed", "Failed");
    assert.equal(mapChatApiError(existing), existing);

    const abortErr = new Error("Aborted");
    abortErr.name = "AbortError";
    assert.equal(mapChatApiError(abortErr).code, "aborted");
  });
});

describe("isTerminalGenerationStatus", () => {
  it("recognizes done and failed as terminal statuses", () => {
    assert.equal(isTerminalGenerationStatus("pending"), false);
    assert.equal(isTerminalGenerationStatus("generating"), false);
    assert.equal(isTerminalGenerationStatus("done"), true);
    assert.equal(isTerminalGenerationStatus("failed"), true);
  });
});
