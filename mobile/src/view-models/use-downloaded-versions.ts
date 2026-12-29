import { getOfflineOwner, localStorage, offlineService } from "@/services";
import { buildDownloadedVersions, type DownloadedVersions } from "@/utils/offline-availability";
import { useEffect, useState } from "react";
import { AppState } from "react-native";

const EMPTY: DownloadedVersions = new Map();

// One shared copy for every badge on screen, so a long conversation does not query the database per message.
let cache: { userId: string; versions: DownloadedVersions } | null = null;
const listeners = new Set<() => void>();
let unsubscribeSources: (() => void) | null = null;
let loading: Promise<void> | null = null;
let dirty = false;

async function refresh(): Promise<void> {
  const userId = getOfflineOwner();
  if (!userId || !offlineService.isSupported) {
    cache = null;
  } else {
    const docs = await localStorage.getOfflineDocuments(userId).catch(() => []);
    cache = { userId, versions: buildDownloadedVersions(docs) };
  }
  listeners.forEach((listener) => listener());
}

function scheduleRefresh(): void {
  if (loading) {
    dirty = true;
    return;
  }
  dirty = false;
  loading = refresh().finally(() => {
    loading = null;
    if (dirty) scheduleRefresh();
  });
}

function attach(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    // A finished or removed download, and coming back to the app, change what is on the device.
    const offlineSubscription = offlineService.subscribe(() => scheduleRefresh());
    const appStateSubscription = AppState.addEventListener("change", (next) => {
      if (next === "active") scheduleRefresh();
    });
    unsubscribeSources = () => {
      offlineSubscription();
      appStateSubscription.remove();
    };
  }
  scheduleRefresh();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      unsubscribeSources?.();
      unsubscribeSources = null;
    }
  };
}

/**
 * Documents downloaded on this device (#287) as `documentId -> versionId`, to tell which cited sources are
 * available offline (#290). `supported` is false where nothing can be downloaded (Expo web).
 */
export function useDownloadedVersions(): { supported: boolean; versions: DownloadedVersions } {
  const [, setTick] = useState(0);
  useEffect(() => attach(() => setTick((n) => n + 1)), []);
  const owner = getOfflineOwner();
  const current = cache && cache.userId === owner ? cache.versions : EMPTY;
  return { supported: offlineService.isSupported, versions: current };
}
