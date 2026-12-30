"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const {
  KEPT_DEVICE_TABLES,
  OFFLINE_DATA_TABLES,
  SYNCED_DATA_TABLES,
  USER_SCOPED_PREFERENCE_PREFIXES,
  isUserScopedPreferenceKey,
  localFilesDirectorySegment,
} = require("../src/utils/offline-cleanup.ts");

describe("offline wipe rules (#291)", () => {
  it("logout/revoked/suspended wipe removes every user table, including documents and conversations", () => {
    for (const table of [
      "documents",
      "conversations",
      "messages",
      "message_references",
      "saved_answers",
      "spaces",
      "offline_spaces",
      "sync_queue",
      "pending_questions",
    ]) {
      assert.equal(OFFLINE_DATA_TABLES.includes(table), true, `${table} must be wiped`);
    }
  });

  it("never wipes device state or the schema bookkeeping", () => {
    for (const table of KEPT_DEVICE_TABLES) {
      assert.equal(OFFLINE_DATA_TABLES.includes(table), false);
      assert.equal(SYNCED_DATA_TABLES.includes(table), false);
    }
  });

  it("identifies per-user preference keys cleared on wipe while keeping device preferences", () => {
    assert.equal(USER_SCOPED_PREFERENCE_PREFIXES.includes("sync_feed_cursor:"), true);
    assert.equal(USER_SCOPED_PREFERENCE_PREFIXES.includes("offline_spaces_complete:"), true);
    assert.equal(isUserScopedPreferenceKey("sync_feed_cursor:user-1"), true);
    assert.equal(isUserScopedPreferenceKey("offline_spaces_complete:user-1"), true);
    for (const deviceKey of ["locale", "theme", "haptic_feedback", "extended_thinking"]) {
      assert.equal(isUserScopedPreferenceKey(deviceKey), false);
    }
  });

  it("a sync reset clears server-derived data only and keeps offline questions", () => {
    assert.equal(SYNCED_DATA_TABLES.includes("documents"), true);
    assert.equal(SYNCED_DATA_TABLES.includes("conversations"), true);
    assert.equal(SYNCED_DATA_TABLES.includes("messages"), true);
    assert.equal(SYNCED_DATA_TABLES.includes("message_references"), true);
    assert.equal(SYNCED_DATA_TABLES.includes("saved_answers"), true);
    assert.equal(SYNCED_DATA_TABLES.includes("spaces"), true);
    assert.equal(SYNCED_DATA_TABLES.includes("offline_spaces"), true);
    assert.equal(SYNCED_DATA_TABLES.includes("pending_questions"), false);
    assert.equal(SYNCED_DATA_TABLES.includes("sync_queue"), false);
    for (const table of SYNCED_DATA_TABLES) {
      assert.equal(OFFLINE_DATA_TABLES.includes(table), true, `${table} must be part of the full wipe`);
    }
  });

  it("builds a folder segment that cannot escape the offline directory", () => {
    assert.equal(localFilesDirectorySegment("user-1"), "user-1");
    assert.equal(localFilesDirectorySegment("a/b"), "a_b");
    assert.equal(localFilesDirectorySegment("../evil"), "___evil");
    assert.equal(localFilesDirectorySegment("a b"), "a_b");
    assert.equal(localFilesDirectorySegment("a/b").includes("/"), false);
  });
});
