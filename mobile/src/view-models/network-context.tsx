import { probeApiReachable, registerNetworkObserver } from "@/services/api";
import {
  INITIAL_NETWORK_STATE,
  networkReducer,
  pendingDelayMs,
  probeDelayMs,
  type NetworkStatus,
} from "@/utils/network-state";
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  type ReactNode,
} from "react";
import { AppState, Platform } from "react-native";

interface NetworkContextValue {
  /** `unknown` until the API answered or failed once: it never disables an action nor shows the banner. */
  status: NetworkStatus;
  isOffline: boolean;
}

const NetworkContext = createContext<NetworkContextValue>({ status: "unknown", isOffline: false });

/**
 * App-wide network state (#290) from API reachability, no native package: requests report their outcome
 * through `registerNetworkObserver`, a failed request is confirmed by a `/health` probe, probes repeat with
 * a backoff while offline, the browser online/offline events (web) and the app returning to the
 * foreground trigger a check. The rules live in `utils/network-state.ts`.
 */
export function NetworkProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(networkReducer, INITIAL_NETWORK_STATE);
  const stateRef = useRef(state);
  // Read by the observer below, which runs outside of render.
  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  useEffect(() => {
    let active = true;
    let probing = false;
    let probeEpoch = 0;
    let probeAbortController: AbortController | null = null;
    let failures = 0;
    let probeTimer: ReturnType<typeof setTimeout> | null = null;

    const clearProbeTimer = () => {
      if (probeTimer) clearTimeout(probeTimer);
      probeTimer = null;
    };

    const invalidateProbe = () => {
      probeEpoch += 1;
      probeAbortController?.abort();
      probeAbortController = null;
      probing = false;
    };

    const probe = async () => {
      if (probing || !active) return;
      probing = true;
      const epoch = probeEpoch;
      const controller = new AbortController();
      probeAbortController = controller;
      clearProbeTimer();
      let ok = false;
      try {
        ok = await probeApiReachable(controller.signal);
      } finally {
        if (probeAbortController === controller) {
          probeAbortController = null;
        }
        if (epoch === probeEpoch) {
          probing = false;
        }
      }
      if (!active || epoch !== probeEpoch) return;
      if (ok) {
        failures = 0;
        dispatch({ type: "probe_ok", now: Date.now() });
        return;
      }
      dispatch({ type: "probe_failed", now: Date.now() });
      probeTimer = setTimeout(() => void probe(), probeDelayMs(failures));
      failures += 1;
    };

    registerNetworkObserver({
      onReachable: () => {
        invalidateProbe();
        failures = 0;
        clearProbeTimer();
        const current = stateRef.current;
        // Most requests succeed while already online: only dispatch when something changes.
        if (current.status === "online" && current.pending === null && current.probeFailures === 0) return;
        dispatch({ type: "request_ok", now: Date.now() });
      },
      onNetworkError: () => {
        // Already offline: the probe loop is running. A probe confirms before the banner shows.
        if (stateRef.current.status !== "offline") void probe();
      },
    });

    const appStateSubscription = AppState.addEventListener("change", (next) => {
      if (next === "active") void probe();
    });

    const onBrowserOffline = () => {
      invalidateProbe();
      dispatch({ type: "device_offline", now: Date.now() });
      clearProbeTimer();
      probeTimer = setTimeout(() => void probe(), probeDelayMs(failures));
    };
    const onBrowserOnline = () => void probe();
    if (Platform.OS === "web" && typeof window !== "undefined") {
      window.addEventListener("offline", onBrowserOffline);
      window.addEventListener("online", onBrowserOnline);
    }

    void probe();

    return () => {
      active = false;
      invalidateProbe();
      clearProbeTimer();
      registerNetworkObserver(null);
      appStateSubscription.remove();
      if (Platform.OS === "web" && typeof window !== "undefined") {
        window.removeEventListener("offline", onBrowserOffline);
        window.removeEventListener("online", onBrowserOnline);
      }
    };
  }, []);

  // A change held back by the minimum dwell time is applied once it has elapsed.
  useEffect(() => {
    const delay = pendingDelayMs(state, Date.now());
    if (delay === null) return;
    const timer = setTimeout(() => dispatch({ type: "tick", now: Date.now() }), delay);
    return () => clearTimeout(timer);
  }, [state]);

  const value = useMemo<NetworkContextValue>(
    () => ({ status: state.status, isOffline: state.status === "offline" }),
    [state.status],
  );

  return <NetworkContext.Provider value={value}>{children}</NetworkContext.Provider>;
}

export function useNetwork(): NetworkContextValue {
  return useContext(NetworkContext);
}
