"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const {
  CONVERSATION_SEARCH_MAX_LENGTH,
  CONVERSATION_TITLE_MAX_LENGTH,
  ChatServiceError,
  QUESTION_MAX_LENGTH,
  QUESTION_MAX_SPACES,
  REPORT_FEEDBACK_MAX_LENGTH,
  buildAllSpacesFilter,
  buildDocumentViewerRouteParams,
  buildListConversationsSearchParams,
  citationNotice,
  computeDaysAgoFromIso,
  formatAnswerForCopy,
  formatAnswerForShare,
  isLegacyTemplateSeedChat,
  isTerminalGenerationStatus,
  isValidReportReason,
  mapChatApiError,
  mapConversationToChatSummary,
  normalizeAssistantEvidence,
  normalizeConversationTitle,
  normalizeQuestionInput,
  normalizeReportFeedback,
  normalizeSpaceIds,
  parseCitationPageDisplay,
  refreshCitationAvailability,
  sortChatsByRecency,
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

describe("citation notices (#279)", () => {
  const citation = (id, extra) => ({
    id,
    marker: 1,
    documentId: `doc-${id}`,
    versionId: "v1",
    documentName: "Notes",
    versionNumber: 1,
    pageOrImageId: "page_1",
    excerpt: `Saved excerpt ${id}`,
    zone: null,
    available: true,
    unavailableReason: null,
    ...extra,
  });
  const deleted = { available: false, unavailableReason: "removed" };
  const reindexing = { available: false, unavailableReason: "reindexing" };

  it("tells a source being re-indexed from one that is gone", () => {
    assert.equal(citationNotice(citation("a")), null);
    assert.equal(citationNotice(citation("a", reindexing)), "reindexing");
    assert.equal(citationNotice(citation("a", deleted)), "removed");
    // An older server sends no reason: never promise that the source comes back.
    assert.equal(citationNotice({ available: false }), "removed");
    // An open source has no notice, whatever else is sent.
    assert.equal(citationNotice({ available: true, unavailableReason: "removed" }), null);
  });

  it("never opens a source being re-indexed or deleted", () => {
    assert.equal(buildDocumentViewerRouteParams(citation("a", reindexing)), null);
    assert.equal(buildDocumentViewerRouteParams(citation("a", deleted)), null);
  });

  it("shows the notice when a source is deleted, keeps its excerpt, and drops it once access is back", () => {
    const shown = [
      { id: "q", content: "Question" },
      { id: "m1", content: "Answer [1]", citations: [citation("a")] },
      { id: "m2", content: "Other [1]", citations: [citation("b")] },
    ];
    const lost = refreshCitationAvailability(shown, [
      { id: "m1", citations: [citation("a", { ...deleted, excerpt: "" })] },
      { id: "m2", citations: [citation("b")] },
    ]);
    assert.equal(citationNotice(lost[1].citations[0]), "removed");
    assert.equal(lost[1].citations[0].excerpt, "Saved excerpt a");
    assert.equal(lost[2], shown[2]);

    const back = refreshCitationAvailability(lost, [{ id: "m1", citations: [citation("a")] }]);
    assert.equal(citationNotice(back[1].citations[0]), null);
    assert.equal(back[1].citations[0].unavailableReason, null);
    assert.notEqual(buildDocumentViewerRouteParams(back[1].citations[0]), null);

    const legacyDowngrade = refreshCitationAvailability(
      [{ id: "m1", citations: [citation("a", reindexing)] }],
      [{ id: "m1", citations: [{ id: "a", available: false }] }],
    );
    assert.equal(citationNotice(legacyDowngrade[0].citations[0]), "removed");
    assert.equal(legacyDowngrade[0].citations[0].unavailableReason, null);
  });

  it("keeps the same list when nothing changed", () => {
    const shown = [{ id: "m1", citations: [citation("a", reindexing)] }];
    assert.equal(
      refreshCitationAvailability(shown, [{ id: "m1", citations: [citation("a", reindexing)] }]),
      shown,
    );
    assert.equal(refreshCitationAvailability(shown, []), shown);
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

describe("conversation history helpers (#144)", () => {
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

  it("builds GET /conversations query params omitting blank q/spaceId", () => {
    assert.equal(
      buildListConversationsSearchParams({
        page: 2,
        limit: 150,
        spaceId: " sp-1 ",
        q: "   algorithm  ",
      }),
      "page=2&limit=100&spaceId=sp-1&q=algorithm",
    );
    assert.equal(
      buildListConversationsSearchParams({
        page: 1,
        limit: 20,
        spaceId: "   ",
        q: "   ",
      }),
      "page=1&limit=20",
    );
    const overlongSearch = "q".repeat(CONVERSATION_SEARCH_MAX_LENGTH + 50);
    const cappedParams = new URLSearchParams(
      buildListConversationsSearchParams({
        page: 0,
        limit: 0,
        q: `  ${overlongSearch}  `,
      }),
    );
    assert.equal(cappedParams.get("page"), null);
    assert.equal(cappedParams.get("limit"), null);
    assert.equal(cappedParams.get("q").length, CONVERSATION_SEARCH_MAX_LENGTH);
  });

  it("maps and sorts conversations by recency with safe date fallbacks", () => {
    const now = Date.parse("2026-12-06T12:00:00.000Z");
    assert.equal(computeDaysAgoFromIso("2026-12-06T09:00:00.000Z", now), 0);
    assert.equal(computeDaysAgoFromIso("2026-12-03T12:00:00.000Z", now), 3);
    assert.equal(computeDaysAgoFromIso("2026-12-07T00:00:00.000Z", now), 0);
    assert.equal(computeDaysAgoFromIso("not-a-date", now), 0);

    const oldChat = mapConversationToChatSummary(
      {
        id: "c-old",
        userId: "u1",
        spaceId: "s1",
        spaceName: "Math 101",
        title: "Old chat",
        messageCount: 2,
        createdAt: "2026-12-01T10:00:00.000Z",
        updatedAt: "2026-12-02T10:00:00.000Z",
      },
      now,
    );
    const newChat = mapConversationToChatSummary(
      {
        id: "c-new",
        userId: "u1",
        spaceId: "s1",
        title: "New chat",
        createdAt: "2026-12-06T11:00:00.000Z",
        updatedAt: "2026-12-06T11:30:00.000Z",
      },
      now,
    );
    const createdOnly = mapConversationToChatSummary(
      {
        id: "c-created",
        userId: "u1",
        spaceId: "s1",
        title: "Created only",
        createdAt: "2026-12-05T12:00:00.000Z",
      },
      now,
    );

    assert.equal(oldChat.daysAgo, 4);
    assert.equal(oldChat.spaceName, "Math 101");
    assert.equal(oldChat.messageCount, 2);
    assert.equal(createdOnly.daysAgo, 1);
    const sorted = sortChatsByRecency([oldChat, createdOnly, newChat]);
    assert.deepEqual(
      sorted.map((c) => c.id),
      ["c-new", "c-created", "c-old"],
    );
    const tieSorted = sortChatsByRecency([
      { id: "b", daysAgo: 2 },
      { id: "a", daysAgo: 2 },
    ]);
    assert.deepEqual(
      tieSorted.map((c) => c.id),
      ["a", "b"],
    );
  });
});
