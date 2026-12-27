"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const {
  ACCESS_TOKEN_EXPIRY_SKEW_MS,
  accessTokenExpiresAt,
  isAccessTokenFresh,
  parseStoredTokens,
  serializeStoredTokens,
} = require("../src/utils/auth-helpers.ts");

describe("access token expiry (#133)", () => {
  it("computes an absolute deadline from expiresIn seconds", () => {
    assert.equal(accessTokenExpiresAt(900, 1_000_000), 1_900_000);
    assert.equal(accessTokenExpiresAt(1, 0), 1_000);
  });

  it("treats missing or invalid expiresIn as already expired", () => {
    assert.equal(accessTokenExpiresAt(0, 5_000), 5_000);
    assert.equal(accessTokenExpiresAt(Number.NaN, 5_000), 5_000);
    assert.equal(accessTokenExpiresAt(-10, 5_000), 5_000);
  });

  it("keeps a token alive until the real expiry minus the safety margin", () => {
    const token = "access";
    assert.equal(isAccessTokenFresh(token, 1_900_000, 1_000_000), true);
    // Inside the skew window: refresh early so a request never starts with a dead token.
    assert.equal(
      isAccessTokenFresh(token, 1_900_000, 1_900_000 - ACCESS_TOKEN_EXPIRY_SKEW_MS),
      false,
    );
    assert.equal(isAccessTokenFresh(token, 1_900_000, 1_950_000), false);
  });

  it("rejects missing tokens, missing deadlines and invalid deadlines", () => {
    assert.equal(isAccessTokenFresh(null, 1_900_000, 1_000_000), false);
    assert.equal(isAccessTokenFresh("", 1_900_000, 1_000_000), false);
    assert.equal(isAccessTokenFresh("access", null, 1_000_000), false);
    assert.equal(isAccessTokenFresh("access", Number.NaN, 1_000_000), false);
  });
});

describe("stored session tokens serialization (#133)", () => {
  const tokens = {
    accessToken: "eyJ.access.token",
    refreshToken: "0b5dd953-8dac-48d7-84b8-ffca498c41ba.secret",
    accessTokenExpiresAt: 1_900_000,
  };

  it("round-trips both tokens and the access deadline", () => {
    const raw = serializeStoredTokens(tokens);
    assert.equal(typeof raw, "string");
    assert.deepEqual(parseStoredTokens(raw), tokens);
  });

  it("serializes nothing when there is no token to keep", () => {
    assert.equal(
      serializeStoredTokens({ accessToken: null, refreshToken: null, accessTokenExpiresAt: null }),
      null,
    );
  });

  it("returns empty tokens for missing or corrupt storage data", () => {
    const empty = { accessToken: null, refreshToken: null, accessTokenExpiresAt: null };
    assert.deepEqual(parseStoredTokens(null), empty);
    assert.deepEqual(parseStoredTokens(""), empty);
    assert.deepEqual(parseStoredTokens("not json"), empty);
    assert.deepEqual(parseStoredTokens("[]"), empty);
    assert.deepEqual(parseStoredTokens("null"), empty);
  });

  it("drops invalid fields individually", () => {
    const raw = JSON.stringify({
      accessToken: 42,
      refreshToken: "refresh-only",
      accessTokenExpiresAt: "tomorrow",
    });
    assert.deepEqual(parseStoredTokens(raw), {
      accessToken: null,
      refreshToken: "refresh-only",
      accessTokenExpiresAt: null,
    });
  });
});
