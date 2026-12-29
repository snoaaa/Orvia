"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const {
  filterSearchableRows,
  isSpacesCacheComplete,
  searchOfflineRows,
  spacesCacheCompleteKey,
} = require("../src/utils/local-search.ts");

const ME = "user-1";
const OTHER = "user-2";

const conversation = (id, extra = {}) => ({
  id,
  user_id: ME,
  space_id: "space-a",
  title: `Cantine ${id}`,
  updated_at: "2026-01-01T00:00:00.000Z",
  ...extra,
});
const message = (id, conversationId, extra = {}) => ({
  id,
  user_id: ME,
  conversation_id: conversationId,
  role: "assistant",
  content: "La cantine ouvre à midi.",
  status: "done",
  created_at: "2026-01-01T00:00:00.000Z",
  ...extra,
});
const reference = (id, conversationId, extra = {}) => ({
  id,
  user_id: ME,
  conversation_id: conversationId,
  document_id: "doc-1",
  version_id: "ver-1",
  document_name: "Règlement",
  page_or_image_id: "page-2",
  excerpt: "La cantine ferme à 14 h.",
  zone_json: null,
  available: 1,
  unavailable_reason: null,
  ...extra,
});
const document = (id, spaceId, extra = {}) => ({
  documentId: id,
  spaceId,
  title: `Cantine ${id}`,
  versionId: "ver-1",
  mimeType: "application/pdf",
  localUri: `file:///offline/${id}.pdf`,
  ...extra,
});
const base = (extra = {}) => ({
  conversations: [],
  messages: [],
  references: [],
  documents: [],
  offlineSpaces: [],
  cachedSpaces: [],
  spacesCacheComplete: false,
  ...extra,
});
const ids = (list, key) => list.map((item) => item[key]);

describe("filterSearchableRows: who owns the rows (#288)", () => {
  it("returns nothing without a signed-in user", () => {
    const data = base({ conversations: [conversation("c1")], messages: [message("m1", "c1")] });
    const out = filterSearchableRows(data, null);
    assert.equal(out.conversations.length, 0);
    assert.equal(out.messages.length, 0);
  });

  it("never returns the rows of another user or rows without an owner", () => {
    const data = base({
      conversations: [conversation("mine"), conversation("theirs", { user_id: OTHER }), conversation("legacy", { user_id: null })],
      messages: [
        message("m1", "mine"),
        message("m2", "mine", { user_id: OTHER }),
        message("m3", "theirs", { user_id: OTHER }),
      ],
      references: [reference("r1", "mine"), reference("r2", "mine", { user_id: OTHER })],
    });
    const out = filterSearchableRows(data, ME);
    assert.deepEqual(ids(out.conversations, "id"), ["mine"]);
    assert.deepEqual(ids(out.messages, "id"), ["m1"]);
    assert.deepEqual(ids(out.references, "id"), ["r1"]);
  });

  it("a search by one user never finds what another user cached on the same device", () => {
    const data = base({ conversations: [conversation("theirs", { user_id: OTHER })] });
    const results = searchOfflineRows(filterSearchableRows(data, ME), "cantine");
    assert.equal(results.conversations.length, 0);
  });
});

describe("filterSearchableRows: lost access (#288)", () => {
  it("drops the references flagged unavailable (removed or being re-indexed)", () => {
    const data = base({
      conversations: [conversation("c1")],
      references: [
        reference("ok", "c1"),
        reference("gone", "c1", { available: 0, unavailable_reason: "removed" }),
        reference("reindex", "c1", { available: 0, unavailable_reason: "reindexing" }),
        reference("flag-only", "c1", { available: 0 }),
        reference("reason-only", "c1", { unavailable_reason: "removed" }),
      ],
    });
    assert.deepEqual(ids(filterSearchableRows(data, ME).references, "id"), ["ok"]);
  });

  it("drops messages and references of a conversation that is no longer stored (evicted on 403/404)", () => {
    const data = base({
      conversations: [conversation("kept")],
      messages: [message("m1", "kept"), message("m2", "evicted")],
      references: [reference("r1", "kept"), reference("r2", "evicted")],
    });
    const out = filterSearchableRows(data, ME);
    assert.deepEqual(ids(out.messages, "id"), ["m1"]);
    assert.deepEqual(ids(out.references, "id"), ["r1"]);
  });

  it("drops unfinished and failed messages and the system role", () => {
    const data = base({
      conversations: [conversation("c1")],
      messages: [
        message("ok", "c1"),
        message("pending", "c1", { status: "pending" }),
        message("generating", "c1", { status: "generating" }),
        message("failed", "c1", { status: "failed" }),
        message("system", "c1", { role: "system" }),
        message("null-status", "c1", { status: null }),
      ],
    });
    assert.deepEqual(ids(filterSearchableRows(data, ME).messages, "id"), ["ok", "null-status"]);
  });

  it("drops a downloaded document whose space is no longer kept offline", () => {
    const data = base({
      documents: [document("d1", "space-a"), document("d2", "space-b"), document("d3", "space-c")],
      offlineSpaces: [
        { spaceId: "space-a", spaceName: "A", state: "ready" },
        { spaceId: "space-b", spaceName: "B", state: "off" },
      ],
    });
    assert.deepEqual(ids(filterSearchableRows(data, ME).documents, "documentId"), ["d1"]);
  });

  it("drops a document without a file on the device", () => {
    const data = base({
      documents: [document("d1", "space-a", { localUri: "" })],
      offlineSpaces: [{ spaceId: "space-a", spaceName: "A", state: "ready" }],
    });
    assert.equal(filterSearchableRows(data, ME).documents.length, 0);
  });
});

describe("filterSearchableRows: the cached spaces list (#288)", () => {
  const data = (spacesCacheComplete, cachedSpaces) =>
    base({
      conversations: [
        conversation("in-space", { space_id: "space-a" }),
        conversation("lost-space", { space_id: "space-gone" }),
        conversation("no-space", { space_id: null }),
      ],
      messages: [message("m1", "lost-space")],
      references: [reference("r1", "lost-space")],
      documents: [document("d-in", "space-a"), document("d-lost", "space-gone")],
      offlineSpaces: [
        { spaceId: "space-a", spaceName: "A", state: "ready" },
        { spaceId: "space-gone", spaceName: "Gone", state: "ready" },
      ],
      cachedSpaces,
      spacesCacheComplete,
    });

  it("hides conversations, messages, references and documents of a space missing from a COMPLETE list", () => {
    const out = filterSearchableRows(data(true, [{ id: "space-a", name: "A" }]), ME);
    assert.deepEqual(ids(out.conversations, "id"), ["in-space", "no-space"]);
    assert.equal(out.messages.length, 0);
    assert.equal(out.references.length, 0);
    assert.deepEqual(ids(out.documents, "documentId"), ["d-in"]);
  });

  it("hides nothing on that basis when the list is PARTIAL (relies on the 403/404 eviction)", () => {
    const out = filterSearchableRows(data(false, [{ id: "space-a", name: "A" }]), ME);
    assert.deepEqual(ids(out.conversations, "id"), ["in-space", "lost-space", "no-space"]);
    assert.equal(out.messages.length, 1);
    assert.equal(out.references.length, 1);
    assert.deepEqual(ids(out.documents, "documentId"), ["d-in", "d-lost"]);
  });

  it("hides nothing when the list is EMPTY, even if it is flagged complete (wiped or never filled)", () => {
    const out = filterSearchableRows(data(true, []), ME);
    assert.deepEqual(ids(out.conversations, "id"), ["in-space", "lost-space", "no-space"]);
    assert.deepEqual(ids(out.documents, "documentId"), ["d-in", "d-lost"]);
  });

  it("an end-to-end search never returns a conversation of a space the complete list no longer holds", () => {
    const rows = filterSearchableRows(data(true, [{ id: "space-a", name: "A" }]), ME);
    const results = searchOfflineRows(rows, "cantine");
    assert.deepEqual(ids(results.conversations, "conversationId"), ["in-space", "no-space"]);
    assert.ok(results.documents.every((hit) => hit.result.documentId !== "d-lost"));
  });
});

describe("isSpacesCacheComplete (#288)", () => {
  it("is complete only when the stored count equals the cached rows", () => {
    assert.equal(isSpacesCacheComplete("12", 12), true);
  });

  it("is not complete without a flag, with the partial flag, or with garbage", () => {
    assert.equal(isSpacesCacheComplete(null, 12), false);
    assert.equal(isSpacesCacheComplete("0", 12), false);
    assert.equal(isSpacesCacheComplete("abc", 12), false);
    assert.equal(isSpacesCacheComplete("", 0), false);
  });

  it("is not complete when the rows changed since (a partial read, a wipe, two reads racing)", () => {
    assert.equal(isSpacesCacheComplete("12", 10), false);
    assert.equal(isSpacesCacheComplete("12", 0), false);
  });

  it("keeps one flag per user", () => {
    assert.notEqual(spacesCacheCompleteKey("a"), spacesCacheCompleteKey("b"));
  });
});
