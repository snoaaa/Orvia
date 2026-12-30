"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const { decideSessionRestore, shouldNotifyUnauthorized } = require("../src/utils/session-restore.ts");
const { parseCachedUser, serializeCachedUser } = require("../src/utils/auth-helpers.ts");

const base = {
  hasStoredSession: true,
  hasAccessToken: true,
  hasCachedUser: true,
  fetchMe: "skipped",
  refresh: "skipped",
};

describe("session restore decision", () => {
  it("signs in when /auth/me succeeds", () => {
    assert.equal(decideSessionRestore({ ...base, fetchMe: "success", refresh: "skipped" }), "authenticated");
  });

  it("signs out when no session is stored", () => {
    assert.equal(
      decideSessionRestore({ ...base, hasStoredSession: false, fetchMe: "skipped" }),
      "signed_out",
    );
  });

  it("signs out when the API rejects the session", () => {
    assert.equal(decideSessionRestore({ ...base, fetchMe: "rejected" }), "signed_out");
    assert.equal(
      decideSessionRestore({ ...base, fetchMe: "unavailable", refresh: "rejected" }),
      "signed_out",
    );
    assert.equal(
      decideSessionRestore({ ...base, hasCachedUser: false, fetchMe: "unavailable", refresh: "rejected" }),
      "signed_out",
    );
  });

  it("stays signed in offline from the cached profile when the network is unavailable", () => {
    // Fresh access token, /auth/me unavailable, refresh unavailable (offline at launch).
    assert.equal(
      decideSessionRestore({ ...base, fetchMe: "unavailable", refresh: "unavailable" }),
      "authenticated_offline",
    );
    // Expired access token, refresh unavailable (offline at launch).
    assert.equal(
      decideSessionRestore({ ...base, fetchMe: "skipped", refresh: "unavailable" }),
      "authenticated_offline",
    );
    // Fresh access token, /auth/me unavailable and no refresh attempt (no refresh token stored).
    assert.equal(
      decideSessionRestore({ ...base, fetchMe: "unavailable", refresh: "skipped" }),
      "authenticated_offline",
    );
    // Refresh succeeded but /auth/me failed right after: keep the last known profile.
    assert.equal(
      decideSessionRestore({ ...base, fetchMe: "unavailable", refresh: "success" }),
      "authenticated_offline",
    );
  });

  it("requires a cached profile and access token for offline restore", () => {
    assert.equal(
      decideSessionRestore({
        ...base,
        hasCachedUser: false,
        fetchMe: "unavailable",
        refresh: "unavailable",
      }),
      "signed_out",
    );
    assert.equal(
      decideSessionRestore({
        ...base,
        hasAccessToken: false,
        fetchMe: "unavailable",
        refresh: "unavailable",
      }),
      "signed_out",
    );
  });
});

describe("cached user serialization", () => {
  it("serializes and parses a valid profile", () => {
    const user = { id: "user-1", email: "student@demo-a.edu", role: "STUDENT", permissions: ["ar:use"] };
    const raw = serializeCachedUser(user);
    assert.equal(typeof raw, "string");
    assert.deepEqual(parseCachedUser(raw), user);
  });

  it("rejects missing or malformed profiles", () => {
    assert.equal(serializeCachedUser(null), null);
    assert.equal(serializeCachedUser(undefined), null);
    assert.equal(serializeCachedUser({}), null);
    assert.equal(serializeCachedUser({ id: "", email: "a@b.c" }), null);
    assert.equal(serializeCachedUser({ id: "u1" }), null);
    assert.equal(parseCachedUser(null), null);
    assert.equal(parseCachedUser(""), null);
    assert.equal(parseCachedUser("not json"), null);
    assert.equal(parseCachedUser("[]"), null);
    assert.equal(parseCachedUser('{"id":"u1"}'), null);
    assert.equal(parseCachedUser('{"email":"a@b.c"}'), null);
    assert.equal(parseCachedUser('{"id":"","email":"a@b.c"}'), null);
  });
});

describe("unauthorized notification guard", () => {
  it("does not trigger sign-out/offline-wipe when 401 refresh failed transiently", () => {
    assert.equal(shouldNotifyUnauthorized(401, "unavailable"), false);
  });

  it("triggers sign-out on 401 when refresh was rejected, skipped, or replay still failed", () => {
    assert.equal(shouldNotifyUnauthorized(401, "rejected"), true);
    assert.equal(shouldNotifyUnauthorized(401, "skipped"), true);
    assert.equal(shouldNotifyUnauthorized(401, "refreshed"), true);
  });

  it("ignores non-401 HTTP statuses", () => {
    assert.equal(shouldNotifyUnauthorized(403, "rejected"), false);
    assert.equal(shouldNotifyUnauthorized(503, "unavailable"), false);
  });
});
