import type { PickedFile, UploadedDocument } from "@/models/document";
import type { Space } from "@/models/space";
import type { UploadProgress } from "@/services";
import {
  classifyImportError,
  isRetryableImportError,
  type ImportErrorKind,
  type ImportFileKind,
} from "@/utils/import-errors";
import { PERMISSIONS } from "@/utils/permissions";
import { useCallback, useEffect, useRef, useState } from "react";
import { useAppSession } from "./app-session-context";

export type { ImportErrorKind, ImportFileKind };

export type ImportState =
  | { status: "idle" }
  | { status: "picking"; spaceId: string }
  | { status: "uploading"; spaceId: string; fileName: string; percent: number }
  | { status: "success"; spaceId: string; fileName: string }
  | {
      status: "error";
      spaceId: string;
      fileName?: string;
      kind: ImportErrorKind;
      /** Wanted file type, for `invalidType`. */
      expected?: ImportFileKind;
      /** Message returned by the API (400/403/404/409/413), shown as is. */
      message?: string;
    };

/** Sends one file to the API; implemented by `documentService` methods. */
export type SendFile = (
  spaceId: string,
  file: PickedFile,
  options: { signal: AbortSignal; onProgress: (progress: UploadProgress) => void },
) => Promise<UploadedDocument>;

const IDLE: ImportState = { status: "idle" };

/**
 * Upload state machine shared by the PDF and photo imports (§4.1): permission,
 * one import at a time, progress, cancel, retry and error classification.
 * Callers only pick and validate a file; this runs the upload.
 *
 * Imports are only offered to users who hold `documents:manage`. The API still
 * enforces permission and school scope; its message is shown on 403.
 *
 * `onImported` runs after a successful upload (the documents list refreshes there).
 */
export function useImportController(options: { onImported?: () => void } = {}) {
  const { isAuthenticated, hasPermission } = useAppSession();
  const canImport = isAuthenticated && hasPermission(PERMISSIONS.DOCUMENTS_MANAGE);

  const [state, setState] = useState<ImportState>(IDLE);
  const abortRef = useRef<AbortController | null>(null);
  const busyRef = useRef(false);
  const lastRef = useRef<{ space: Space; file: PickedFile; send: SendFile } | null>(null);
  const canImportRef = useRef(canImport);
  const onImportedRef = useRef(options.onImported);
  useEffect(() => {
    onImportedRef.current = options.onImported;
  });

  useEffect(() => {
    canImportRef.current = canImport;
    if (!canImport) {
      abortRef.current?.abort();
      lastRef.current = null;
      busyRef.current = false;
    }
  }, [canImport]);

  useEffect(() => () => abortRef.current?.abort(), []);

  /** Claims the controller before picking. Returns false if not allowed or busy. */
  const begin = useCallback(
    (space: Space): boolean => {
      if (!canImport || busyRef.current) return false;
      busyRef.current = true;
      lastRef.current = null;
      setState({ status: "picking", spaceId: space.id });
      return true;
    },
    [canImport],
  );

  /** Ends a `begin` without uploading (picker cancelled). */
  const release = useCallback(() => {
    busyRef.current = false;
    setState(IDLE);
  }, []);

  /** Ends a `begin` with an error shown on the status bar. */
  const fail = useCallback(
    (
      space: Space,
      kind: ImportErrorKind,
      extra: { fileName?: string; expected?: ImportFileKind } = {},
    ) => {
      busyRef.current = false;
      if (!canImportRef.current) {
        setState(IDLE);
        return;
      }
      setState({ status: "error", spaceId: space.id, kind, ...extra });
    },
    [],
  );

  const upload = useCallback(async (space: Space, file: PickedFile, send: SendFile) => {
    if (!canImportRef.current) {
      busyRef.current = false;
      lastRef.current = null;
      setState(IDLE);
      return;
    }
    const controller = new AbortController();
    abortRef.current = controller;
    lastRef.current = { space, file, send };
    setState({ status: "uploading", spaceId: space.id, fileName: file.name, percent: 0 });
    try {
      await send(space.id, file, {
        signal: controller.signal,
        onProgress: ({ loaded, total }) => {
          const percent = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 0;
          setState((s) =>
            s.status === "uploading" && s.percent !== percent ? { ...s, percent } : s,
          );
        },
      });
      setState({ status: "success", spaceId: space.id, fileName: file.name });
      onImportedRef.current?.();
    } catch (err) {
      const result = classifyImportError(err);
      if (result.kind === "cancelled") {
        setState(IDLE);
      } else {
        setState({
          status: "error",
          spaceId: space.id,
          fileName: file.name,
          kind: result.kind,
          message: "message" in result ? result.message : undefined,
        });
      }
    } finally {
      busyRef.current = false;
      abortRef.current = null;
    }
  }, []);

  const retry = useCallback(async () => {
    const last = lastRef.current;
    if (!canImportRef.current || !last || busyRef.current) return;
    busyRef.current = true;
    await upload(last.space, last.file, last.send);
  }, [upload]);

  const cancel = useCallback(() => abortRef.current?.abort(), []);
  const dismiss = useCallback(() => {
    if (!busyRef.current) setState(IDLE);
  }, []);

  const effectiveState = canImport ? state : IDLE;

  return {
    canImport,
    state: effectiveState,
    isBusy: effectiveState.status === "picking" || effectiveState.status === "uploading",
    canRetry:
      effectiveState.status === "error" &&
      effectiveState.fileName !== undefined &&
      isRetryableImportError(effectiveState.kind),
    begin,
    release,
    fail,
    upload,
    retry,
    cancel,
    dismiss,
  };
}

export type ImportController = ReturnType<typeof useImportController>;
