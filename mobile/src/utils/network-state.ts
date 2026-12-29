/**
 * Pure state machine behind the app-wide network state (#290). No React or Expo import, so it runs under
 * `node --test`. The provider feeds it events and schedules the probes and timers it asks for.
 *
 * "online" means the Orvia API answered, not only that the phone has a network. A failed request is never
 * enough to go offline: the provider probes `GET /health` first and reports the probe result here.
 */

export type NetworkStatus = "unknown" | "online" | "offline";

export interface NetworkState {
  /** What the app shows and what disables actions. */
  status: NetworkStatus;
  /** When `status` last changed (ms), 0 while unknown. */
  changedAt: number;
  /** A change held back by the minimum dwell time, applied on the next `tick`. */
  pending: NetworkStatus | null;
  /** Probes that failed in a row, used for the backoff while offline. */
  probeFailures: number;
}

export type NetworkEvent =
  /** Any HTTP response from the API: it is reachable. */
  | { type: "request_ok"; now: number }
  /** The `/health` probe answered. */
  | { type: "probe_ok"; now: number }
  /** The `/health` probe failed (after a failed request, or while already offline). */
  | { type: "probe_failed"; now: number }
  /** The browser says the device lost its network (web only): certain, no probe needed. */
  | { type: "device_offline"; now: number }
  /** Re-evaluates a held back change. */
  | { type: "tick"; now: number };

/** Minimum time between two visible changes, so a flaky link does not make the banner flap. */
export const MIN_DWELL_MS = 1500;

export const INITIAL_NETWORK_STATE: NetworkState = {
  status: "unknown",
  changedAt: 0,
  pending: null,
  probeFailures: 0,
};

/** Probe delays while offline: 2 s, 4 s, 8 s, 15 s, then every 30 s. */
const PROBE_BACKOFF_MS = [2000, 4000, 8000, 15000, 30000];

/** Delay before the next probe, given how many probes failed in a row (0 = first one). */
export function probeDelayMs(failures: number): number {
  const index = Math.min(Math.max(0, Math.floor(failures)), PROBE_BACKOFF_MS.length - 1);
  return PROBE_BACKOFF_MS[index];
}

/** Milliseconds until a held back change can be applied, null when nothing is waiting. */
export function pendingDelayMs(state: NetworkState, now: number): number | null {
  if (state.pending === null) return null;
  return Math.max(0, state.changedAt + MIN_DWELL_MS - now);
}

function moveTo(state: NetworkState, target: NetworkStatus, now: number): NetworkState {
  if (target === state.status) return state.pending === null ? state : { ...state, pending: null };
  if (state.status === "unknown" || now - state.changedAt >= MIN_DWELL_MS) {
    return { ...state, status: target, changedAt: now, pending: null };
  }
  return { ...state, pending: target };
}

/**
 * Whether an HTTP status from `/health` means the Orvia API itself answered.
 * Reverse-proxy gateway errors (502/503/504) indicate the API backend is unreachable.
 */
export function isHealthHttpStatusReachable(status: number): boolean {
  return status !== 502 && status !== 503 && status !== 504;
}

export function networkReducer(state: NetworkState, event: NetworkEvent): NetworkState {
  switch (event.type) {
    case "request_ok":
    case "probe_ok":
      return moveTo({ ...state, probeFailures: 0 }, "online", event.now);
    case "probe_failed":
      return moveTo({ ...state, probeFailures: state.probeFailures + 1 }, "offline", event.now);
    case "device_offline":
      return moveTo(state, "offline", event.now);
    case "tick":
      return state.pending === null ? state : moveTo(state, state.pending, event.now);
  }
}
