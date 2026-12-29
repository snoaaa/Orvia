"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const {
  LOCAL_PASSAGES_PER_DOCUMENT,
  LOCAL_SEARCH_LIMIT,
  filterSearchableRows,
  matchScore,
  searchOfflineRows,
} = require("../src/utils/local-search.ts");
const { highlightMatches } = require("../src/utils/search-helpers.ts");

const USER = "user-1";

const conversation = (id, title, extra = {}) => ({
  id,
  user_id: USER,
  space_id: "space-a",
  title,
  updated_at: "2026-01-01T00:00:00.000Z",
  ...extra,
});
const message = (id, conversationId, content, extra = {}) => ({
  id,
  user_id: USER,
  conversation_id: conversationId,
  role: "assistant",
  content,
  status: "done",
  created_at: "2026-01-01T00:00:00.000Z",
  ...extra,
});
const reference = (id, conversationId, extra = {}) => ({
  id,
  user_id: USER,
  conversation_id: conversationId,
  document_id: "doc-1",
  version_id: "ver-1",
  document_name: "Student handbook",
  page_or_image_id: "page-14",
  excerpt: "A lost card is renewed at the front desk.",
  zone_json: null,
  available: 1,
  unavailable_reason: null,
  ...extra,
});
const rows = (extra = {}) => ({
  conversations: [],
  messages: [],
  references: [],
  documents: [],
  offlineSpaces: [],
  cachedSpaces: [],
  spacesCacheComplete: false,
  ...extra,
});
const search = (data, query, options) => searchOfflineRows(filterSearchableRows(data, USER), query, options);

describe("matchScore (#288)", () => {
  it("ignores case and accents in both directions", () => {
    assert.ok(matchScore("Règlement de l'École", "reglement ecole") > 0);
    assert.ok(matchScore("Reglement de l'Ecole", "RÈGLEMENT ÉCOLE") > 0);
  });

  it("matches the start of a word, not the middle", () => {
    assert.ok(matchScore("Cartes perdues", "carte") > 0);
    assert.equal(matchScore("Elle écarte la carte", "arte"), 0);
  });

  it("needs every typed word", () => {
    assert.ok(matchScore("renouveler la carte étudiant", "carte étudiant") > 0);
    assert.equal(matchScore("renouveler la carte", "carte étudiant"), 0);
  });

  it("ranks the whole phrase and repeated words higher", () => {
    const phrase = matchScore("student card renewal", "student card");
    const scattered = matchScore("card of the student", "student card");
    assert.ok(phrase > scattered);
    assert.ok(matchScore("card card card", "card") > matchScore("card", "card"));
  });

  it("finds a word that is the start of another typed word", () => {
    assert.ok(matchScore("Cartes de cantine", "car cartes") > 0);
  });

  it("returns 0 for empty text or a query without words", () => {
    assert.equal(matchScore("", "carte"), 0);
    assert.equal(matchScore("carte", "  "), 0);
  });
});

describe("searchOfflineRows: conversations (#288)", () => {
  it("finds a conversation by its title and shows the title as the snippet", () => {
    const data = rows({ conversations: [conversation("c1", "Renouvellement carte étudiant")] });
    const { conversations } = search(data, "renouvellement");
    assert.equal(conversations.length, 1);
    assert.equal(conversations[0].matchedIn, "title");
    assert.equal(conversations[0].snippet, "Renouvellement carte étudiant");
  });

  it("finds a conversation by the text of a question or an answer", () => {
    const data = rows({
      conversations: [conversation("c1", "Chat 1")],
      messages: [
        message("m1", "c1", "Quand ouvre la bibliothèque ?", { role: "user" }),
        message("m2", "c1", "La bibliothèque ouvre à 8 h."),
      ],
    });
    const { conversations } = search(data, "bibliotheque");
    assert.equal(conversations[0].matchedIn, "message");
    assert.equal(conversations[0].messageMatches, 2);
    assert.match(conversations[0].snippet, /bibliothèque/i);
  });

  it("produces a snippet the screen can highlight around the match", () => {
    const long = `${"mot ".repeat(80)}la cantine ferme à midi ${"fin ".repeat(40)}`;
    const data = rows({ conversations: [conversation("c1", "Chat")], messages: [message("m1", "c1", long)] });
    const hit = search(data, "cantine").conversations[0];
    const parts = highlightMatches(hit.snippet, "cantine");
    assert.ok(parts.some((part) => part.match && part.text.toLowerCase() === "cantine"));
  });

  it("ranks a title match above a message match, then the most recent", () => {
    const data = rows({
      conversations: [
        conversation("old", "Cantine", { updated_at: "2026-01-01T00:00:00.000Z" }),
        conversation("recent", "Cantine", { updated_at: "2026-02-01T00:00:00.000Z" }),
        conversation("body", "Autre"),
      ],
      messages: [message("m1", "body", "La cantine est ouverte.")],
    });
    const ids = search(data, "cantine").conversations.map((c) => c.conversationId);
    assert.deepEqual(ids, ["recent", "old", "body"]);
  });

  it("limits the number of results", () => {
    const many = Array.from({ length: LOCAL_SEARCH_LIMIT + 10 }, (_, i) => conversation(`c${i}`, `Cantine ${i}`));
    assert.equal(search(rows({ conversations: many }), "cantine").conversations.length, LOCAL_SEARCH_LIMIT);
  });

  it("filters by space", () => {
    const data = rows({
      conversations: [
        conversation("a", "Cantine", { space_id: "space-a" }),
        conversation("b", "Cantine", { space_id: "space-b" }),
      ],
    });
    assert.deepEqual(
      search(data, "cantine", { spaceId: "space-b" }).conversations.map((c) => c.conversationId),
      ["b"],
    );
  });

  it("returns nothing for a query without words, never everything", () => {
    const data = rows({ conversations: [conversation("c1", "Cantine")] });
    assert.equal(search(data, "  ").conversations.length, 0);
  });
});

describe("searchOfflineRows: documents and references (#288)", () => {
  const downloaded = {
    documentId: "doc-1",
    spaceId: "space-a",
    title: "Student handbook",
    versionId: "ver-1",
    mimeType: "application/pdf",
    localUri: "file:///offline/doc-1.pdf",
  };
  const offlineSpaces = [{ spaceId: "space-a", spaceName: "School life", state: "ready" }];

  it("finds a downloaded document by its title, with no passage", () => {
    const hit = search(rows({ documents: [downloaded], offlineSpaces }), "handbook").documents[0];
    assert.equal(hit.downloaded, true);
    assert.equal(hit.result.title, "Student handbook");
    assert.equal(hit.result.spaceName, "School life");
    assert.deepEqual(hit.result.passages, []);
  });

  it("finds a downloaded document by the name of its space", () => {
    const hits = search(rows({ documents: [downloaded], offlineSpaces }), "school life").documents;
    assert.equal(hits.length, 1);
  });

  it("finds a cited passage with its page, and says the downloaded file is the cited version", () => {
    const data = rows({
      conversations: [conversation("c1", "Chat")],
      references: [reference("r1", "c1")],
      documents: [downloaded],
      offlineSpaces,
    });
    const hit = search(data, "lost card").documents[0];
    assert.equal(hit.result.passages[0].pageNumber, 14);
    assert.equal(hit.result.passages[0].versionId, "ver-1");
    assert.deepEqual(hit.passageSources, [{ conversationId: "c1", viewable: true }]);
  });

  it("does not offer the viewer for a passage of another version than the downloaded one", () => {
    const data = rows({
      conversations: [conversation("c1", "Chat")],
      references: [reference("r1", "c1", { version_id: "ver-0" })],
      documents: [downloaded],
      offlineSpaces,
    });
    assert.equal(search(data, "lost card").documents[0].passageSources[0].viewable, false);
  });

  it("finds a cited passage of a document that is not downloaded, and opens its conversation", () => {
    const data = rows({ conversations: [conversation("c1", "Chat")], references: [reference("r1", "c1")] });
    const hit = search(data, "front desk").documents[0];
    assert.equal(hit.downloaded, false);
    assert.equal(hit.conversationId, "c1");
    assert.equal(hit.passageSources[0].viewable, false);
  });

  it("lists a passage cited in several answers once", () => {
    const data = rows({
      conversations: [conversation("c1", "Chat"), conversation("c2", "Chat 2")],
      references: [reference("r1", "c1"), reference("r2", "c2")],
    });
    const hit = search(data, "lost card").documents[0];
    assert.equal(hit.result.passageCount, 1);
    assert.equal(hit.result.passages.length, 1);
  });

  it("keeps the best passages and counts all of them", () => {
    const refs = Array.from({ length: LOCAL_PASSAGES_PER_DOCUMENT + 3 }, (_, i) =>
      reference(`r${i}`, "c1", { excerpt: `Lost card rule number ${i}`, page_or_image_id: `page-${i + 1}` }),
    );
    const data = rows({ conversations: [conversation("c1", "Chat")], references: refs });
    const hit = search(data, "lost card").documents[0];
    assert.equal(hit.result.passages.length, LOCAL_PASSAGES_PER_DOCUMENT);
    assert.equal(hit.result.passageCount, LOCAL_PASSAGES_PER_DOCUMENT + 3);
  });

  it("a space filter only keeps downloaded documents of that space", () => {
    const data = rows({
      conversations: [conversation("c1", "Chat")],
      references: [reference("r1", "c1", { document_id: "doc-9", excerpt: "front desk" })],
      documents: [downloaded],
      offlineSpaces,
    });
    assert.equal(search(data, "handbook", { spaceId: "space-a" }).documents.length, 1);
    assert.equal(search(data, "handbook", { spaceId: "space-b" }).documents.length, 0);
    assert.equal(search(data, "front desk", { spaceId: "space-a" }).documents.length, 0);
  });

  it("reads a damaged zone as no zone and a free-form page id as page 1", () => {
    const data = rows({
      conversations: [conversation("c1", "Chat")],
      references: [reference("r1", "c1", { zone_json: "{broken", page_or_image_id: "img-x" })],
    });
    const passage = search(data, "lost card").documents[0].result.passages[0];
    assert.equal(passage.zone, null);
    assert.equal(passage.pageNumber, 1);
  });
});
