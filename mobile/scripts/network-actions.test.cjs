"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const {
  CAN_SEND_WHILE_OFFLINE,
  isActionBlockedOffline,
  isActionQueuedOffline,
  networkReasonKey,
} = require("../src/utils/network-actions.ts");

const ALL = ["send", "save", "share", "report", "import", "download", "renameChat", "deleteChat", "onlineSearch"];

describe("actions blocked while offline (#290)", () => {
  it("blocks every network action offline and none online or while unknown", () => {
    for (const action of ALL) {
      assert.equal(isActionBlockedOffline(action, false), false, `${action} online`);
      if (action !== "send" || !CAN_SEND_WHILE_OFFLINE) {
        assert.equal(isActionBlockedOffline(action, true), true, `${action} offline`);
      }
    }
  });

  it("lets a question be asked offline: it is queued, not blocked (#289)", () => {
    assert.equal(CAN_SEND_WHILE_OFFLINE, true);
    assert.equal(isActionBlockedOffline("send", true), false);
    assert.equal(isActionQueuedOffline("send", true), true);
    assert.equal(isActionQueuedOffline("send", false), false);
    assert.equal(isActionQueuedOffline("save", true), false);
  });

  it("gives every action an explanation", () => {
    for (const action of ALL) assert.ok(networkReasonKey(action));
    assert.equal(networkReasonKey("save"), networkReasonKey("report"));
  });
});
