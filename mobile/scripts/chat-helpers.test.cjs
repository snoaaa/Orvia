"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const {
  CONVERSATION_TITLE_MAX_LENGTH,
  ChatServiceError,
  QUESTION_MAX_LENGTH,
  QUESTION_MAX_SPACES,
  REPORT_FEEDBACK_MAX_LENGTH,
  buildAllSpacesFilter,
  buildDocumentViewerRouteParams,
  formatAnswerForCopy,
  formatAnswerForShare,
  isLegacyTemplateSeedChat,
  isTerminalGenerationStatus,
  isValidReportReason,
  mapChatApiError,
  normalizeAssistantEvidence,
  normalizeConversationTitle,
  normalizeQuestionInput,
  normalizeReportFeedback,
  normalizeSpaceIds,
  parseCitationPageDisplay,
  stripCitationMarkers,
  stripLegacySeedChats,
  tokenizeCitationText,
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

describe("tokenizeCitationText, parseCitationPageDisplay, and buildDocumentViewerRouteParams (#141)", () => {
  it("tokenizes valid single, stacked, and grouped markers while keeping unbacked brackets literal", () => {
    const valid = new Set([1, 2]);
    assert.deepEqual(
      tokenizeCitationText("Gradient descent [1], chain rule [1, 2], array[99].", valid),
      [
        { type: "text", value: "Gradient descent " },
        { type: "citation", marker: 1, label: "[1]" },
        { type: "text", value: ", chain rule " },
        { type: "citation", marker: 1, label: "[1]" },
        { type: "text", value: " " },
        { type: "citation", marker: 2, label: "[2]" },
        { type: "text", value: ", array[99]." },
      ],
    );
  });

  it("extracts page numbers from page_* IDs and preserves image IDs verbatim", () => {
    assert.deepEqual(parseCitationPageDisplay("page_14"), { kind: "page", page: 14 });
    assert.deepEqual(parseCitationPageDisplay("7"), { kind: "page", page: 7 });
    assert.deepEqual(parseCitationPageDisplay("img_slide_3"), {
      kind: "id",
      label: "img_slide_3",
    });
  });

  it("builds viewer route params for available citations and refuses unavailable ones", () => {
    const unavailable = buildDocumentViewerRouteParams({
      id: "c1",
      marker: 1,
      documentId: "doc-1",
      versionId: "ver-1",
      documentName: "Removed syllabus",
      versionNumber: 2,
      pageOrImageId: "page_4",
      excerpt: "Old passage",
      zone: null,
      available: false,
    });
    assert.equal(unavailable, null);

    const route = buildDocumentViewerRouteParams({
      id: "c2",
      marker: 2,
      documentId: "doc-2",
      versionId: "ver-5",
      documentName: "Deep Learning Notes",
      versionNumber: 3,
      pageOrImageId: "page_14",
      excerpt: "Backpropagation computes gradients.",
      zone: { x: 0.1, y: 0.4, width: 0.8, height: 0.12 },
      available: true,
    });
    assert.deepEqual(route, {
      pathname: "/documents/[id]",
      params: {
        id: "doc-2",
        version: "ver-5",
        available: "true",
        title: "Deep Learning Notes",
        marker: "2",
        versionNo: "3",
        pageOrImageId: "page_14",
        page: "14",
        zone: '{"x":0.1,"y":0.4,"width":0.8,"height":0.12}',
        excerpt: "Backpropagation computes gradients.",
      },
    });
  });
});

describe("answer copy, share, and report helpers (#143)", () => {
  it("validates report reasons and normalizes optional feedback up to 2000 chars", () => {
    assert.equal(isValidReportReason("hallucination"), true);
    assert.equal(isValidReportReason("incorrect_citation"), true);
    assert.equal(isValidReportReason("unknown_reason"), false);
    assert.equal(normalizeReportFeedback("   "), undefined);
    const longFeedback = "x".repeat(REPORT_FEEDBACK_MAX_LENGTH + 50);
    assert.equal(normalizeReportFeedback(longFeedback).length, REPORT_FEEDBACK_MAX_LENGTH);
  });

  it("formats answer text with sources for copy, omitting sources on notEnoughEvidence", () => {
    const sampleCitations = [
      {
        id: "c1",
        marker: 1,
        documentId: "d1",
        versionId: "v2",
        documentName: "Course Notes",
        versionNumber: 2,
        pageOrImageId: "page_5",
        excerpt: "...",
        zone: null,
        available: true,
      },
    ];
    assert.equal(
      formatAnswerForCopy({
        content: "Gradient descent minimizes loss [1].",
        citations: sampleCitations,
        notEnoughEvidence: false,
      }),
      "Gradient descent minimizes loss [1].\n\nSources:\n[1] Course Notes (v2, p. 5)",
    );
    assert.equal(
      formatAnswerForCopy({
        content: "Not enough evidence.",
        citations: sampleCitations,
        notEnoughEvidence: true,
      }),
      "Not enough evidence.",
    );
  });

  it("expands relative sharePath with apiBaseUrl for system share", () => {
    const text = formatAnswerForShare({
      content: "Answer",
      shareResult: {
        messageId: "m1",
        shareToken: "tok",
        sharePath: "/conversations/shared/tok",
        shareText: "Answer\n\nLink: /conversations/shared/tok",
      },
      apiBaseUrl: "http://172.20.10.2:8084/",
    });
    assert.equal(
      text,
      "Answer\n\nLink: http://172.20.10.2:8084/conversations/shared/tok",
    );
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
