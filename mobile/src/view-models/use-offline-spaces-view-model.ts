import { useI18n } from "@/i18n";
import { ApiError, fetchOfflineEstimate, localStorage, offlineService, type OfflineSpaceRecord } from "@/services";
import {
  formatBytes,
  reconcileOfflineSpaceRecord,
  type OfflineEstimateSpace,
  type OfflineSpaceState,
} from "@/utils/offline-download";
import { PERMISSIONS } from "@/utils/permissions";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useAppSession } from "./app-session-context";

export interface OfflineSpaceRow {
  spaceId: string;
  spaceName: string;
  /** PDF and image documents of the space the user can read: what would be downloaded. */
  documentCount: number;
  /** Real size of those files; a lower bound while `unknownSizeCount` is above 0. */
  sizeBytes: number;
  unknownSizeCount: number;
  state: OfflineSpaceState;
  downloadedBytes: number;
  totalBytes: number;
  errorKind: string | null;
}

/** Offline spaces screen (#287): sizes from the API, choice and progress from the device. */
export function useOfflineSpacesViewModel() {
  const { translations, locale } = useI18n();
  const { user, hasPermission } = useAppSession();
  const userId = user?.id ?? null;
  const allowed = hasPermission(PERMISSIONS.OFFLINE_SELECT);
  const supported = offlineService.isSupported;

  const [estimate, setEstimate] = useState<OfflineEstimateSpace[] | null>(null);
  const [records, setRecords] = useState<Record<string, OfflineSpaceRecord>>({});
  const [isLoading, setIsLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [isOffline, setIsOffline] = useState(false);
  const [freeSpace, setFreeSpace] = useState<number | null>(() => offlineService.getFreeDiskSpace());

  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    if (!userId || !allowed) return;
    let active = true;
    Promise.all([
      localStorage.getOfflineSpaces(userId).catch((): OfflineSpaceRecord[] => []),
      fetchOfflineEstimate().then(
        (res) => ({ ok: true as const, spaces: res.spaces }),
        (err: unknown) => ({ ok: false as const, err }),
      ),
    ]).then(([stored, outcome]) => {
      if (!active) return;
      setRecords(
        Object.fromEntries(
          stored.map((r) => [
            r.spaceId,
            reconcileOfflineSpaceRecord(r, offlineService.isRunning(r.spaceId)),
          ]),
        ),
      );
      if (outcome.ok) {
        setEstimate(outcome.spaces);
        setIsOffline(false);
        setLoadFailed(false);
      } else {
        // Offline: the spaces already on the phone are still listed with the sizes stored when downloaded.
        const err = outcome.err;
        const network = err instanceof ApiError && (err.isNetworkError || err.status === 0);
        setIsOffline(network);
        setLoadFailed(!network || stored.length === 0);
        setEstimate(null);
      }
      setFreeSpace(offlineService.getFreeDiskSpace());
      setIsLoading(false);
    });
    return () => {
      active = false;
    };
  }, [userId, allowed, reloadKey]);

  const reload = useCallback(() => {
    setIsLoading(true);
    setLoadFailed(false);
    setReloadKey((key) => key + 1);
  }, []);

  useEffect(() => {
    if (!userId) return;
    return offlineService.subscribe((eventUserId, record) => {
      if (eventUserId !== userId) return;
      setRecords((prev) => {
        if (record.state === "off") {
          const { [record.spaceId]: _removed, ...rest } = prev;
          return rest;
        }
        return { ...prev, [record.spaceId]: record };
      });
      setFreeSpace(offlineService.getFreeDiskSpace());
    });
  }, [userId]);

  const rows = useMemo<OfflineSpaceRow[]>(() => {
    const known = new Map<string, OfflineSpaceRow>();
    for (const space of estimate ?? []) {
      const record = records[space.spaceId];
      known.set(space.spaceId, {
        spaceId: space.spaceId,
        spaceName: space.spaceName,
        documentCount: space.viewableCount,
        sizeBytes: space.viewableBytes,
        unknownSizeCount: space.viewableUnknownSizeCount,
        state: record?.state ?? "off",
        downloadedBytes: record?.downloadedBytes ?? 0,
        totalBytes: record?.totalBytes || space.viewableBytes,
        errorKind: record?.errorKind ?? null,
      });
    }
    // Spaces on the phone that the server no longer lists (or while offline): keep them manageable.
    for (const record of Object.values(records)) {
      if (known.has(record.spaceId)) continue;
      known.set(record.spaceId, {
        spaceId: record.spaceId,
        spaceName: record.spaceName,
        documentCount: record.documentCount,
        sizeBytes: record.totalBytes,
        unknownSizeCount: 0,
        state: record.state,
        downloadedBytes: record.downloadedBytes,
        totalBytes: record.totalBytes,
        errorKind: record.errorKind,
      });
    }
    return [...known.values()].sort((a, b) => a.spaceName.localeCompare(b.spaceName));
  }, [estimate, records]);

  const target = (row: OfflineSpaceRow) => ({ spaceId: row.spaceId, spaceName: row.spaceName });

  const setOffline = useCallback(
    async (row: OfflineSpaceRow, enabled: boolean) => {
      if (!userId || !supported) return;
      if (enabled) await offlineService.start(userId, target(row));
      else await offlineService.cancel(userId, row.spaceId);
    },
    [userId, supported],
  );
  const pause = useCallback((row: OfflineSpaceRow) => offlineService.pause(row.spaceId), []);
  const resume = useCallback(
    async (row: OfflineSpaceRow) => {
      if (userId) await offlineService.resume(userId, target(row));
    },
    [userId],
  );
  const removeData = useCallback(
    async (row: OfflineSpaceRow) => {
      if (userId) await offlineService.remove(userId, row.spaceId);
    },
    [userId],
  );

  const errorMessage = useCallback(
    (kind: string | null): string | null => {
      switch (kind) {
        case null:
          return null;
        case "storage_full":
          return translations.offline.errorStorageFull;
        case "network":
          return translations.offline.errorNetwork;
        case "unauthorized":
          return translations.offline.errorUnauthorized;
        case "forbidden":
          return translations.offline.errorForbidden;
        case "not_found":
          return translations.offline.errorNotFound;
        default:
          return translations.offline.errorUnknown;
      }
    },
    [translations],
  );

  const freeSpaceLabel =
    freeSpace === null ? null : translations.offline.freeSpace.replace("{size}", formatBytes(freeSpace, locale));

  return {
    allowed,
    supported,
    rows,
    isLoading: Boolean(userId && allowed) && isLoading,
    loadFailed,
    isOffline,
    freeSpaceLabel,
    reload,
    setOffline,
    pause,
    resume,
    removeData,
    errorMessage,
  };
}
