"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const {
  SPACES_MAX_LIMIT,
  SPACES_MAX_SEARCH_LENGTH,
  buildListSpacesPath,
  classifySpacesError,
  mergeSpacesPage,
} = require("../src/utils/space-helpers.ts");

function fakeApiError(message, opts = {}) {
  const err = new Error(message);
  err.name = "ApiError";
  err.status = opts.status ?? 0;
  err.isNetworkError = Boolean(opts.isNetworkError);
  return err;
}

describe("buildListSpacesPath (#135)", () => {
  it("returns base path for empty or invalid query values", () => {
    assert.equal(buildListSpacesPath(), "/documents/spaces");
    assert.equal(buildListSpacesPath({ page: 0, limit: -5, search: "   " }), "/documents/spaces");
  });

  it("clamps limit, floors page/limit, trims and caps search, and includes schoolId", () => {
    const longSearch = "x".repeat(SPACES_MAX_SEARCH_LENGTH + 25);
    const path = buildListSpacesPath({
      page: 2.8,
      limit: 500,
      search: `  ${longSearch}  `,
      schoolId: "  school-1  ",
    });
    assert.equal(
      path,
      `/documents/spaces?page=2&limit=${SPACES_MAX_LIMIT}&search=${"x".repeat(SPACES_MAX_SEARCH_LENGTH)}&schoolId=school-1`,
    );
  });
});

describe("classifySpacesError (#135)", () => {
  it("classifies network, 401, 403, and generic errors", () => {
    assert.equal(classifySpacesError(fakeApiError("Offline", { isNetworkError: true })), "network");
    assert.equal(classifySpacesError(fakeApiError("Status 0", { status: 0 })), "network");
    assert.equal(classifySpacesError(fakeApiError("Unauthorized", { status: 401 })), "unauthenticated");
    assert.equal(classifySpacesError(fakeApiError("Forbidden", { status: 403 })), "forbidden");
    assert.equal(classifySpacesError(fakeApiError("Server error", { status: 500 })), "generic");
    assert.equal(classifySpacesError(new Error("Unknown")), "generic");
  });
});

describe("mergeSpacesPage (#135)", () => {
  it("replaces page 1 and deduplicates subsequent pages by id", () => {
    const s1 = { id: "s1", name: "Algebra" };
    const s2 = { id: "s2", name: "Biology" };
    const s3 = { id: "s3", name: "Chemistry" };

    assert.deepEqual(mergeSpacesPage([s1], [s2], 1), [s2]);
    assert.deepEqual(mergeSpacesPage([s1, s2], [s2, s3], 2), [s1, s2, s3]);
  });
});
