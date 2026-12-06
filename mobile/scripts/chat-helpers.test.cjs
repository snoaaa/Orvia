"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const {
  CONVERSATION_TITLE_MAX_LENGTH,
  ChatServiceError,
  QUESTION_MAX_LENGTH,
  QUESTION_MAX_SPACES,
  buildAllSpacesFilter,
  isLegacyTemplateSeedChat,
  isTerminalGenerationStatus,
  mapChatApiError,
  normalizeAssistantEvidence,
  normalizeConversationTitle,
  normalizeQuestionInput,
  normalizeSpaceIds,
  stripCitationMarkers,
  stripLegacySeedChats,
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

describe("stripCitationMarkers and normalizeAssistantEvidence (#142)", () => {
  it("strips numeric citation markers cleanly without breaking newlines, links, or code", () => {
    assert.equal(
      stripCitationMarkers("No evidence found in your course notes [1]."),
      "No evidence found in your course notes.",
    );
    assert.equal(
      stripCitationMarkers("First point [1][2], second point [1, 12]!"),
      "First point, second point!",
    );
    assert.equal(
      stripCitationMarkers("- Item one [1]\n- Item two [2]"),
      "- Item one\n- Item two",
    );
    assert.equal(
      stripCitationMarkers(
        "Check [guide](https://example.com) or `items[1]`:\n```js\nconst v = list[2];\n```",
      ),
      "Check [guide](https://example.com) or `items[1]`:\n```js\nconst v = list[2];\n```",
    );
  });

  it("drops invented citations and markers when notEnoughEvidence is true", () => {
    const normalized = normalizeAssistantEvidence({
      content: "The documents available do not contain this information [1].",
      notEnoughEvidence: true,
      citations: [{ id: "fake-ref" }],
    });
    assert.equal(normalized.notEnoughEvidence, true);
    assert.equal(
      normalized.content,
      "The documents available do not contain this information.",
    );
    assert.deepEqual(normalized.citations, []);
  });

  it("preserves content and citations when notEnoughEvidence is false", () => {
    const citations = [{ id: "ref-1", marker: 1 }];
    const normalized = normalizeAssistantEvidence({
      content: "Gradients flow backwards [1].",
      notEnoughEvidence: false,
      citations,
    });
    assert.equal(normalized.notEnoughEvidence, false);
    assert.equal(normalized.content, "Gradients flow backwards [1].");
    assert.deepEqual(normalized.citations, citations);
  });
});

describe("legacy seed cleanup and title normalization", () => {
  it("strips starter template mock conversations while keeping user conversations", () => {
    const { cleaned, removedAny } = stripLegacySeedChats([
      { id: "1", title: "Expo Job offer" },
      { id: "5", title: "Austin magician review" },
      { id: "conv-123", title: "Backpropagation notes" },
      { id: "1", title: "User renamed chat" },
    ]);
    assert.equal(removedAny, true);
    assert.deepEqual(cleaned, [
      { id: "conv-123", title: "Backpropagation notes" },
      { id: "1", title: "User renamed chat" },
    ]);
    assert.equal(isLegacyTemplateSeedChat({ id: "15", title: "Debugging Expo CLI" }), true);
    assert.equal(isLegacyTemplateSeedChat({ id: "real-uuid", title: "Exam prep" }), false);
  });

  it("normalizes conversation titles within backend 191-char cap", () => {
    assert.equal(normalizeConversationTitle("  Quantum\n  Mechanics \t "), "Quantum Mechanics");
    assert.equal(normalizeConversationTitle("   "), "");
    const tooLong = "t".repeat(CONVERSATION_TITLE_MAX_LENGTH + 40);
    assert.equal(
      normalizeConversationTitle(tooLong).length,
      CONVERSATION_TITLE_MAX_LENGTH,
    );
  });
});
