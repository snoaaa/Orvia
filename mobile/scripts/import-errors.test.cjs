"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const {
  classifyImportError,
  isRetryableImportError,
} = require("../src/utils/import-errors.ts");

const apiError = (status, message = "boom", extra = {}) => ({
  status,
  message,
  isNetworkError: false,
  ...extra,
});

describe("import error classification (#136)", () => {
  it("maps the API statuses to a kind and keeps the API message", () => {
    assert.deepEqual(classifyImportError(apiError(403, "No access")), {
      kind: "forbidden",
      message: "No access",
    });
    assert.deepEqual(classifyImportError(apiError(404, "Space not found")), {
      kind: "notFound",
      message: "Space not found",
    });
    assert.deepEqual(classifyImportError(apiError(409, "Duplicate")), {
      kind: "duplicate",
      message: "Duplicate",
    });
    assert.deepEqual(classifyImportError(apiError(413, "Too big")), {
      kind: "payloadTooLarge",
      message: "Too big",
    });
    assert.deepEqual(classifyImportError(apiError(400, "Bad PDF")), {
      kind: "badRequest",
      message: "Bad PDF",
    });
    assert.deepEqual(classifyImportError(apiError(401)), { kind: "unauthenticated" });
  });

  it("recognises network failures and cancellations", () => {
    assert.deepEqual(
      classifyImportError(apiError(0, "x", { isNetworkError: true, code: "NETWORK_ERROR" })),
      { kind: "network" },
    );
    assert.deepEqual(
      classifyImportError(apiError(0, "x", { isNetworkError: true, code: "TIMEOUT" })),
      { kind: "network" },
    );
    assert.deepEqual(classifyImportError(apiError(0, "x", { code: "ABORTED" })), {
      kind: "cancelled",
    });
  });

  it("falls back to generic for 5xx and unknown errors", () => {
    assert.deepEqual(classifyImportError(apiError(500)), { kind: "generic" });
    assert.deepEqual(classifyImportError(new Error("x")), { kind: "generic" });
    assert.deepEqual(classifyImportError(null), { kind: "generic" });
  });

  it("only offers retry when sending the same file again can work", () => {
    for (const kind of ["network", "generic", "unauthenticated"]) {
      assert.equal(isRetryableImportError(kind), true, kind);
    }
    for (const kind of [
      "invalidType",
      "tooLarge",
      "payloadTooLarge",
      "duplicate",
      "forbidden",
      "notFound",
      "badRequest",
      "cameraDenied",
    ]) {
      assert.equal(isRetryableImportError(kind), false, kind);
    }
  });
});
