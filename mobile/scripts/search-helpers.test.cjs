"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const {
  NO_SEARCH_FILTERS,
  SEARCH_MAX_LENGTH,
  buildSearchPath,
  buildSearchResultRoute,
  classifySearchError,
  countSearchFilters,
  highlightMatches,
  mergeSearchResults,
} = require("../src/utils/search-helpers.ts");
const { parseCitationZone, parsePageNumber } = require("../src/utils/document-citation.ts");

function apiError(status, isNetworkError = false) {
  const err = new Error("failed");
  err.name = "ApiError";
  err.status = status;
  err.isNetworkError = isNetworkError;
  return err;
}

const passage = {
  versionId: "v2",
  pageNumber: 14,
  pageOrImageId: "page-14",
  sectionTitle: null,
  excerpt: "  A lost card costs 2000 F.  ",
  zone: { x: 0.1, y: 0.2, width: 0.5, height: 0.1 },
};
const result = {
  documentId: "d1",
  title: "Student handbook",
  versionId: "v3",
  passages: [passage],
};

describe("buildSearchPath (#283)", () => {
  it("sends the trimmed words and only the chosen filters", () => {
    assert.equal(
      buildSearchPath({ ...NO_SEARCH_FILTERS, q: "  lost card " }, 1),
      "/search?q=lost+card",
    );
    assert.equal(
      buildSearchPath(
        { q: "card", spaceId: "s1", type: "pdf", language: "fr", period: "month" },
        3,
        new Date("2026-12-27T10:00:00Z"),
      ),
      "/search?q=card&spaceId=s1&type=pdf&language=fr&from=2026-11-27&page=3",
    );
  });

  it("caps the text like the API", () => {
    const path = buildSearchPath({ ...NO_SEARCH_FILTERS, q: "x".repeat(500) }, 1);
    assert.equal(path, `/search?q=${"x".repeat(SEARCH_MAX_LENGTH)}`);
  });

  it("counts the active filters", () => {
    assert.equal(countSearchFilters(NO_SEARCH_FILTERS), 0);
    assert.equal(countSearchFilters({ ...NO_SEARCH_FILTERS, type: "pdf", period: "week" }), 2);
  });
});

describe("classifySearchError (#283)", () => {
  it("names each failure", () => {
    assert.equal(classifySearchError(apiError(0, true)), "offline");
    assert.equal(classifySearchError(apiError(401)), "unauthenticated");
    assert.equal(classifySearchError(apiError(403)), "forbidden");
    assert.equal(classifySearchError(apiError(429)), "tooMany");
    assert.equal(classifySearchError(apiError(503)), "unavailable");
    assert.equal(classifySearchError(apiError(504)), "unavailable");
    assert.equal(classifySearchError(apiError(500)), "generic");
    assert.equal(classifySearchError(new Error("x")), "generic");
  });
});

describe("buildSearchResultRoute (#283)", () => {
  it("opens the page and zone of the passage, in its version", () => {
    const { pathname, params } = buildSearchResultRoute(result, passage);
    assert.equal(pathname, "/documents/[id]");
    assert.equal(params.id, "d1");
    assert.equal(params.version, "v2");
    assert.equal(params.excerpt, "A lost card costs 2000 F.");
    // Read back the way the viewer does.
    assert.equal(parsePageNumber(params.page, params.pageOrImageId), 14);
    assert.deepEqual(parseCitationZone(params.zone), passage.zone);
  });

  it("opens the start of a document found by its title", () => {
    assert.deepEqual(buildSearchResultRoute(result).params, {
      id: "d1",
      title: "Student handbook",
      version: "v3",
    });
  });
});

describe("mergeSearchResults (#283)", () => {
  it("does not repeat a document", () => {
    const merged = mergeSearchResults([result], [result, { ...result, documentId: "d2" }]);
    assert.deepEqual(merged.map((r) => r.documentId), ["d1", "d2"]);
  });
});

describe("highlightMatches (#283)", () => {
  const marked = (text, query, max) =>
    highlightMatches(text, query, max).filter((p) => p.match).map((p) => p.text);
  const whole = (text, query, max) => highlightMatches(text, query, max).map((p) => p.text).join("");

  it("ignores case and accents and matches from the start of a word", () => {
    assert.deepEqual(marked("Une École, des écoles", "l'ecole"), ["École", "école"]);
    assert.deepEqual(marked("Il écarte les Cartes de la salle", "la carte"), ["Carte"]);
    assert.deepEqual(marked("Le TD de la salle B2", "TD"), ["TD"]);
    assert.deepEqual(marked("Une carte étudiante", "car carte"), ["carte"]);
  });

  it("keeps the whole text", () => {
    assert.equal(whole("C++ (2024) notes", "(.*) notes"), "C++ (2024) notes");
    assert.deepEqual(highlightMatches("Plain", "other"), [{ text: "Plain", match: false }]);
    assert.deepEqual(highlightMatches("", "other"), []);
  });

  it("cuts a long passage around the first match", () => {
    const text = `${"before ".repeat(100)}target ${"after ".repeat(100)}`;
    const shown = whole(text, "target", 200);
    assert.ok(shown.startsWith("…before"));
    assert.ok(shown.endsWith("…"));
    assert.ok(shown.length <= 202);
    assert.deepEqual(marked(text, "target", 200), ["target"]);
  });
});
