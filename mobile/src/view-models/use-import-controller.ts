import type { PickedFile, UploadedDocument } from "@/models/document";
import type { Space } from "@/models/space";
import { ApiError, type UploadProgress } from "@/services";
import { PERMISSIONS } from "@/utils/permissions";
import { useCallback, useEffect, useRef, useState } from "react";
import { useAppSession } from "./app-session-context";

/** What the user was asked to pick; selects the wording of the "wrong type" error. */
export type ImportFileKind = "pdf" | "image";

export type ImportErrorKind =
  | "invalidType"
  | "cameraDenied"
  | "tooLarge"
  | "network"
  | "unauthenticated"
  | "api"
  | "generic";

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
      /** Message returned by the API (400/403/409/413), shown as is. */
      message?: string;
    };

/** Sends one file to the API; implemented by `documentService` methods. */
export type SendFile = (
  spaceId: string,
  file: PickedFile,
  options: { signal: AbortSignal; onProgress: (progress: UploadProgress) => void },
) => Promise<UploadedDocument>;

const IDLE: ImportState = { status: "idle" };

function classifyError(err: unknown): { kind: ImportErrorKind; message?: string } {
  if (err instanceof ApiError) {
    if (err.isNetworkError) return { kind: "network" };
    if (err.status === 401) return { kind: "unauthenticated" };
    if (err.status >= 400 && err.status < 500) return { kind: "api", message: err.message };
  }
  return { kind: "generic" };
}

/**
 * Upload state machine shared by the PDF and photo imports (§4.1): permission,
 * one import at a time, progress, cancel, retry and error classification.
 * Callers only pick and validate a file; this runs the upload.
 *
 * The import actions are only offered to users with `documents:manage`; the
 * API still enforces permission and school scope and its message is shown on 403.
 */
export function useImportController() {
  const { isAuthenticated, hasPermission } = useAppSession();
  const canImport = isAuthenticated && hasPermission(PERMISSIONS.DOCUMENTS_MANAGE);

  const [state, setState] = useState<ImportState>(IDLE);
  const abortRef = useRef<AbortController | null>(null);
  const busyRef = useRef(false);
  const lastRef = useRef<{ space: Space; file: PickedFile; send: SendFile } | null>(null);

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

  /** Ends a `begin` with an error shown on the space. */
  const fail = useCallback(
    (
      space: Space,
      kind: ImportErrorKind,
      extra: { fileName?: string; expected?: ImportFileKind } = {},
    ) => {
      busyRef.current = false;
      setState({ status: "error", spaceId: space.id, kind, ...extra });
    },
    [],
  );

  const upload = useCallback(async (space: Space, file: PickedFile, send: SendFile) => {
    const controller = new AbortController();
    abortRef.current = controller;
    lastRef.current = { space, file, send };
    setState({ status: "uploading", spaceId: space.id, fileName: file.name, percent: 0 });
    try {
      await send(space.id, file, {
        signal: controller.signal,
        onProgress: ({ loaded, total }) => {
          const percent = Math.min(100, Math.round((loaded / total) * 100));
          setState((s) =>
            s.status === "uploading" && s.percent !== percent ? { ...s, percent } : s,
          );
        },
      });
      setState({ status: "success", spaceId: space.id, fileName: file.name });
    } catch (err) {
      if (err instanceof ApiError && err.code === "ABORTED") {
        setState(IDLE);
      } else {
        setState({
          status: "error",
          spaceId: space.id,
          fileName: file.name,
          ...classifyError(err),
        });
      }
    } finally {
      busyRef.current = false;
      abortRef.current = null;
    }
  }, []);

  const retry = useCallback(async () => {
    const last = lastRef.current;
    if (!last || busyRef.current) return;
    busyRef.current = true;
    await upload(last.space, last.file, last.send);
  }, [upload]);

  const cancel = useCallback(() => abortRef.current?.abort(), []);
  const dismiss = useCallback(() => {
    if (!busyRef.current) setState(IDLE);
  }, []);

  return {
    canImport,
    state,
    isBusy: state.status === "picking" || state.status === "uploading",
    canRetry:
      state.status === "error" &&
      state.fileName !== undefined &&
      state.kind !== "invalidType" &&
      state.kind !== "tooLarge",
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
