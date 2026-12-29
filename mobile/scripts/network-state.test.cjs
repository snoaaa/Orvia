"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const {
  INITIAL_NETWORK_STATE,
  MIN_DWELL_MS,
  isHealthHttpStatusReachable,
  networkReducer,
  pendingDelayMs,
  probeDelayMs,
} = require("../src/utils/network-state.ts");

const run = (events, from = INITIAL_NETWORK_STATE) => events.reduce(networkReducer, from);

describe("network state reducer (#290)", () => {
  it("starts unknown and leaves it on the first answer", () => {
    assert.equal(INITIAL_NETWORK_STATE.status, "unknown");
    assert.equal(run([{ type: "request_ok", now: 10 }]).status, "online");
    assert.equal(run([{ type: "probe_failed", now: 10 }]).status, "offline");
  });

  it("goes offline only on a failed probe or the browser offline event", () => {
    const online = run([{ type: "request_ok", now: 0 }]);
    const later = 10_000;
    assert.equal(networkReducer(online, { type: "probe_failed", now: later }).status, "offline");
    assert.equal(networkReducer(online, { type: "device_offline", now: later }).status, "offline");
    assert.equal(networkReducer(online, { type: "tick", now: later }).status, "online");
  });

  it("comes back online on any answer from the API", () => {
    const offline = run([{ type: "probe_failed", now: 0 }]);
    assert.equal(networkReducer(offline, { type: "request_ok", now: 5000 }).status, "online");
    assert.equal(networkReducer(offline, { type: "probe_ok", now: 5000 }).status, "online");
  });

  it("holds back a change that comes too soon, then applies it on tick", () => {
    const online = run([{ type: "request_ok", now: 0 }, { type: "request_ok", now: 100 }]);
    const flipped = networkReducer(run([{ type: "probe_failed", now: 0 }]), { type: "probe_ok", now: 200 });
    assert.equal(flipped.status, "offline", "held back: the last change was 200 ms ago");
    assert.equal(flipped.pending, "online");
    assert.equal(pendingDelayMs(flipped, 200), MIN_DWELL_MS - 200);
    assert.equal(networkReducer(flipped, { type: "tick", now: 500 }).status, "offline");
    assert.equal(networkReducer(flipped, { type: "tick", now: MIN_DWELL_MS }).status, "online");
    assert.equal(online.status, "online");
  });

  it("drops a held back change when the state settles back", () => {
    const offline = run([{ type: "probe_failed", now: 0 }]);
    const held = networkReducer(offline, { type: "probe_ok", now: 100 });
    assert.equal(held.pending, "online");
    const settled = networkReducer(held, { type: "probe_failed", now: 200 });
    assert.equal(settled.status, "offline");
    assert.equal(settled.pending, null);
    assert.equal(pendingDelayMs(settled, 200), null);
  });

  it("counts failed probes for the backoff and resets on success", () => {
    const failed = run([
      { type: "probe_failed", now: 0 },
      { type: "probe_failed", now: 2000 },
      { type: "probe_failed", now: 6000 },
    ]);
    assert.equal(failed.probeFailures, 3);
    assert.equal(networkReducer(failed, { type: "request_ok", now: 20_000 }).probeFailures, 0);
  });

  it("backs off 2, 4, 8, 15 then 30 seconds", () => {
    assert.deepEqual(
      [0, 1, 2, 3, 4, 5, 50].map(probeDelayMs),
      [2000, 4000, 8000, 15000, 30000, 30000, 30000],
    );
  });

  it("treats reverse-proxy 502/503/504 health responses as unreachable", () => {
    assert.equal(isHealthHttpStatusReachable(200), true);
    assert.equal(isHealthHttpStatusReachable(404), true);
    assert.equal(isHealthHttpStatusReachable(502), false);
    assert.equal(isHealthHttpStatusReachable(503), false);
    assert.equal(isHealthHttpStatusReachable(504), false);
  });
});
