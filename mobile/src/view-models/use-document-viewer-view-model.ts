import { useI18n } from "@/i18n";
import type {
  CitationZone,
  DocumentViewerParams,
  DocumentViewerPayload,
  DocumentViewerStatus,
} from "@/models/document";
import { DocumentViewerError, documentService } from "@/services";
import {
  clampPage,
  parseCitationZone,
  parsePageNumber,
} from "@/utils/document-citation";
import {
  logViewerFailure,
  viewerFailure,
  viewerStatusForStage,
  type ViewerFailure,
} from "@/utils/viewer-errors";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useAppSession } from "./app-session-context";

const MIN_ZOOM = 0.75;
const MAX_ZOOM = 3;
const ZOOM_STEP = 0.25;

interface LoadState {
  key: string;
  status: DocumentViewerStatus;
  payload: DocumentViewerPayload | null;
}

export function useDocumentViewerViewModel(params: DocumentViewerParams) {
  const {
    isAuthenticated,
    isReady: isSessionReady,
    canReadDocuments,
    refreshSession,
  } = useAppSession();
  const { translations } = useI18n();

  const initialPage = parsePageNumber(params.page, params.pageOrImageId);
  const zone = useMemo<CitationZone | null>(
    () => parseCitationZone(params.zone),
    [params.zone],
  );
  const excerpt = params.excerpt?.trim() || null;

  const markerNumber = params.marker ? parseInt(params.marker, 10) : undefined;
  const marker =
    markerNumber !== undefined && Number.isFinite(markerNumber) && markerNumber >= 1
      ? markerNumber
      : null;

  const parsedVersionNo =
    params.versionNo && /^\d+$/.test(params.versionNo)
      ? Number(params.versionNo)
      : params.version && /^\d+$/.test(params.version)
        ? Number(params.version)
        : undefined;

  const trimmedVersion = params.version?.trim();
  const hasExplicitVersion = Boolean(trimmedVersion && trimmedVersion !== "latest");
  const unavailableCitation = params.available === "false";

  const docKey = `${params.id}:${trimmedVersion || "latest"}`;
  const targetKey = `${docKey}:${initialPage}:${params.zone ?? ""}:${params.marker ?? ""}`;

  const [reloadNonce, setReloadNonce] = useState<number>(0);
  const requestKey = `${docKey}:${reloadNonce}`;

  const [loadState, setLoadState] = useState<LoadState | null>(null);
  const [pageState, setPageState] = useState<{ key: string; page: number }>({
    key: targetKey,
    page: initialPage,
  });
  const [reportedTotal, setReportedTotal] = useState<{
    key: string;
    total: number;
  } | null>(null);
  const [zoomState, setZoomState] = useState<{ key: string; scale: number }>({
    key: targetKey,
    scale: 1,
  });
  const [focusSequence, setFocusSequence] = useState<number>(1);
  const [excerptState, setExcerptState] = useState<{
    key: string;
    expanded: boolean;
  }>({
    key: targetKey,
    expanded: Boolean(excerpt),
  });
  const [renderError, setRenderError] = useState<{
    key: string;
    status: DocumentViewerStatus;
  } | null>(null);

  const blockedByPermissions =
    isAuthenticated && !canReadDocuments && !hasExplicitVersion;

  useEffect(() => {
    if (!isSessionReady || blockedByPermissions || unavailableCitation) {
      return;
    }

    let active = true;
    let activePayload: DocumentViewerPayload | null = null;
    const controller = new AbortController();

    documentService
      .loadDocumentForViewer({
        documentId: params.id,
        versionRef: trimmedVersion,
        versionNoHint: parsedVersionNo,
        fallbackTitle: params.title,
        signal: controller.signal,
      })
      .then((loaded) => {
        if (!active) {
          loaded.dispose?.();
          return;
        }
        activePayload = loaded;
        setLoadState({
          key: requestKey,
          status: "ready",
          payload: loaded,
        });
      })
      .catch((err) => {
        if (!active) return;
        const nextStatus: DocumentViewerStatus =
          err instanceof DocumentViewerError ? err.code : "error";
        if (nextStatus === "error" || nextStatus === "display") {
          logViewerFailure(
            params.id,
            viewerFailure(nextStatus === "display" ? "read_file" : "download", err),
          );
        }
        setLoadState({
          key: requestKey,
          status: nextStatus,
          payload: null,
        });
      });

    return () => {
      active = false;
      controller.abort();
      activePayload?.dispose?.();
    };
  }, [
    params.id,
    trimmedVersion,
    parsedVersionNo,
    params.title,
    requestKey,
    isSessionReady,
    blockedByPermissions,
    unavailableCitation,
  ]);

  const activeLoad = loadState?.key === requestKey ? loadState : null;
  const status: DocumentViewerStatus = unavailableCitation
    ? "not_found"
    : blockedByPermissions
      ? "forbidden"
      : renderError?.key === requestKey
        ? renderError.status
        : !isSessionReady
          ? "loading"
          : activeLoad
            ? activeLoad.status
            : "loading";
  const payload = status === "ready" ? activeLoad?.payload ?? null : null;

  const knownPageCount =
    reportedTotal?.key === requestKey
      ? reportedTotal.total
      : payload?.pageCount && payload.pageCount >= 1
        ? payload.pageCount
        : null;

  const rawPage = pageState.key === targetKey ? pageState.page : initialPage;
  const currentPage =
    knownPageCount !== null
      ? clampPage(rawPage, knownPageCount)
      : Math.max(1, Math.floor(rawPage));
  const totalPages = knownPageCount ?? Math.max(currentPage, 1);

  // Keep citedPage decoupled from the cross-hook `initialPage` binding via Number()
  // so React Compiler's preserve-manual-memoization keeps every state setter stable.
  const citedPage =
    payload?.sourceKind === "image"
      ? null
      : zone || excerpt
        ? clampPage(Number(initialPage), totalPages)
        : null;

  const zoomScale = zoomState.key === targetKey ? zoomState.scale : 1;
  const excerptExpanded =
    excerptState.key === targetKey ? excerptState.expanded : Boolean(excerpt);

  const onPagesLoaded = useCallback(
    (count: number) => {
      if (!Number.isFinite(count) || count < 1) return;
      setReportedTotal({ key: requestKey, total: count });
    },
    [requestKey],
  );

  const goToPage = useCallback(
    (targetPage: number) => {
      setPageState({
        key: targetKey,
        page: clampPage(targetPage, totalPages),
      });
    },
    [targetKey, totalPages],
  );

  const prevPage = useCallback(() => {
    setPageState({
      key: targetKey,
      page: Math.max(1, currentPage - 1),
    });
  }, [targetKey, currentPage]);

  const nextPage = useCallback(() => {
    setPageState({
      key: targetKey,
      page: Math.min(totalPages, currentPage + 1),
    });
  }, [targetKey, currentPage, totalPages]);

  const focusCitationZone = useCallback(() => {
    setFocusSequence((n) => n + 1);
  }, []);

  const jumpToCitation = useCallback(() => {
    if (citedPage) {
      setPageState({
        key: targetKey,
        page: clampPage(citedPage, totalPages),
      });
    }
    setFocusSequence((n) => n + 1);
  }, [citedPage, targetKey, totalPages]);

  const setZoomScale = useCallback(
    (next: number) => {
      const clamped = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Number(next.toFixed(2))));
      setZoomState({ key: targetKey, scale: clamped });
    },
    [targetKey],
  );

  const zoomIn = useCallback(() => {
    setZoomScale(zoomScale + ZOOM_STEP);
  }, [setZoomScale, zoomScale]);

  const zoomOut = useCallback(() => {
    setZoomScale(zoomScale - ZOOM_STEP);
  }, [setZoomScale, zoomScale]);

  const resetZoom = useCallback(() => {
    setZoomState({ key: targetKey, scale: 1 });
  }, [targetKey]);

  const toggleExcerpt = useCallback(() => {
    setExcerptState({ key: targetKey, expanded: !excerptExpanded });
  }, [targetKey, excerptExpanded]);

  const retry = useCallback(() => {
    setRenderError(null);
    void refreshSession().finally(() => {
      setReloadNonce((n) => n + 1);
    });
  }, [refreshSession]);

  const onRenderError = useCallback(
    (failure: ViewerFailure) => {
      logViewerFailure(params.id, failure);
      setRenderError({
        key: requestKey,
        status: viewerStatusForStage(failure.stage),
      });
    },
    [params.id, requestKey],
  );

  // Kept from the loaded document when only its display failed, so the header still says which one it is.
  const loaded = activeLoad?.payload ?? null;
  const title = loaded?.title ?? params.title ?? translations.viewer.titleFallback;
  const versionNumber = loaded?.versionNumber ?? parsedVersionNo;

  const activeZone =
    zone && (payload?.sourceKind === "image" || citedPage === null || currentPage === citedPage)
      ? zone
      : null;

  return {
    status,
    payload,
    title,
    versionNumber,
    sourceKind: payload?.sourceKind ?? null,
    currentPage,
    totalPages,
    citedPage,
    zone,
    activeZone,
    excerpt,
    marker,
    zoomScale,
    canZoomIn: zoomScale < MAX_ZOOM,
    canZoomOut: zoomScale > MIN_ZOOM,
    focusSequence,
    excerptExpanded,
    onPagesLoaded,
    onRenderError,
    goToPage,
    prevPage,
    nextPage,
    jumpToCitation,
    focusCitationZone,
    setZoomScale,
    zoomIn,
    zoomOut,
    resetZoom,
    toggleExcerpt,
    retry,
  };
}
