import type { Space } from "@/models/space";
import type { SharedPdfFile } from "@/utils/shared-pdf";
import { useCallback, useEffect, useRef, useState } from "react";
import type { SharedImportOutcome } from "./shared-pdf-context";
import { useImportController } from "./use-import-controller";
import { usePdfImport } from "./use-pdf-import-view-model";
import { usePhotoImport } from "./use-photo-import-view-model";

export type ImportAction = "pdf" | "camera" | "gallery";
/** `shared` is a PDF received from another app's share menu (#136). */
type PendingAction = ImportAction | "shared";

/**
 * Import actions of the documents browser (§4.1): PDF, take a photo, choose
 * from the gallery. One controller is shared by all of them, so a single import
 * runs at a time and one status is shown.
 *
 * With a `spaceId` (the "Filtered by" chip) the file goes into that space.
 * Without one, the space picker opens first (`isChoosingSpace`) and the import
 * starts when `chooseSpace` is called. `onImported` refreshes the list.
 *
 * A PDF shared from another app (`importShared`, #136) goes through the same steps. `onSharedFinished` tells when its
 * staged copy can be deleted: after a success, a cancel (space picker or upload), a dismissal, an error that retrying
 * cannot fix, or leaving the screen before completion. After an error that Retry can fix, the copy is kept until
 * Retry, Dismiss, replacement, or unmount.
 */
export function useDocumentImportViewModel(options: {
  spaceId?: string;
  spaceName?: string;
  onImported?: () => void;
  onSharedFinished?: (outcome: SharedImportOutcome, fileUri?: string) => void;
}) {
  const controller = useImportController({ onImported: options.onImported });
  const { canImport, isBusy, state, canRetry, retry, cancel, dismiss } = controller;
  const { importPdf, importSharedPdf } = usePdfImport(controller);
  const { takePhoto, pickFromGallery } = usePhotoImport(controller);
  const [pendingAction, setPendingAction] = useState<PendingAction | null>(null);

  const cleanSpaceId = options.spaceId?.trim() || undefined;

  // The shared file being imported, and whether its upload already started (to tell a cancel from "not started").
  const sharedFileRef = useRef<SharedPdfFile | null>(null);
  const sharedStartedRef = useRef(false);
  const unmountTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onSharedFinishedRef = useRef(options.onSharedFinished);
  useEffect(() => {
    onSharedFinishedRef.current = options.onSharedFinished;
  });

  const finishShared = useCallback((outcome: SharedImportOutcome) => {
    const file = sharedFileRef.current;
    sharedFileRef.current = null;
    sharedStartedRef.current = false;
    if (file) onSharedFinishedRef.current?.(outcome, file.uri);
  }, []);

  // Delete any active/retryable staged copy if the user navigates away from Documents (StrictMode-safe).
  useEffect(() => {
    if (unmountTimerRef.current) {
      clearTimeout(unmountTimerRef.current);
      unmountTimerRef.current = null;
    }
    return () => {
      const remaining = sharedFileRef.current;
      if (!remaining) return;
      unmountTimerRef.current = setTimeout(() => {
        unmountTimerRef.current = null;
        if (sharedFileRef.current === remaining) {
          finishShared({ status: "cancelled" });
        }
      }, 0);
    };
  }, [finishShared]);

  useEffect(() => {
    if (!canImport && sharedFileRef.current) {
      finishShared({ status: "cancelled" });
    }
  }, [canImport, finishShared]);

  useEffect(() => {
    if (!sharedFileRef.current) return;
    if (state.status === "picking" || state.status === "uploading") {
      sharedStartedRef.current = true;
    } else if (state.status === "success") {
      finishShared({ status: "success" });
    } else if (state.status === "error") {
      // A failure that Retry can fix keeps the copy; Retry runs the same file again.
      if (!canRetry) finishShared({ status: "error", retryable: false });
    } else if (sharedStartedRef.current) {
      // Idle after it started: the upload was cancelled or the error was dismissed.
      finishShared({ status: "cancelled" });
    }
  }, [state, canRetry, finishShared]);

  const run = useCallback(
    (action: PendingAction, space: Space) => {
      if (action === "shared") {
        const file = sharedFileRef.current;
        if (file) return importSharedPdf(space, file);
        return undefined;
      }
      if (action === "pdf") return importPdf(space);
      if (action === "camera") return takePhoto(space);
      return pickFromGallery(space);
    },
    [importPdf, importSharedPdf, takePhoto, pickFromGallery],
  );

  const start = useCallback(
    (action: PendingAction) => {
      if (!canImport || isBusy) return;
      if (cleanSpaceId) {
        void run(action, { id: cleanSpaceId, name: options.spaceName?.trim() ?? "" });
      } else {
        setPendingAction(action);
      }
    },
    [canImport, isBusy, cleanSpaceId, options.spaceName, run],
  );

  /**
   * Imports a PDF shared from another app. Returns false when busy or not allowed; supersedes any idle
   * previous shared file (e.g., sitting in a retryable error or space picker) cleanly.
   */
  const importShared = useCallback(
    (file: SharedPdfFile): boolean => {
      if (!canImport || isBusy) return false;
      if (sharedFileRef.current && sharedFileRef.current.uri !== file.uri) {
        finishShared({ status: "cancelled" });
      } else {
        sharedFileRef.current = null;
        sharedStartedRef.current = false;
      }
      if (state.status === "error" || state.status === "success") {
        dismiss();
      }
      sharedFileRef.current = file;
      sharedStartedRef.current = false;
      start("shared");
      return true;
    },
    [canImport, isBusy, state.status, dismiss, finishShared, start],
  );

  const chooseSpace = useCallback(
    (space: Space) => {
      const action = canImport ? pendingAction : null;
      setPendingAction(null);
      if (action) void run(action, space);
    },
    [canImport, pendingAction, run],
  );

  const cancelSpaceChoice = useCallback(() => {
    const wasShared = pendingAction === "shared";
    setPendingAction(null);
    // The user gave up before choosing a space: the shared copy is not needed any more.
    if (wasShared) finishShared({ status: "cancelled" });
  }, [pendingAction, finishShared]);

  return {
    canImport,
    state,
    isBusy,
    canRetry,
    isChoosingSpace: canImport && pendingAction !== null,
    importPdf: () => start("pdf"),
    takePhoto: () => start("camera"),
    pickFromGallery: () => start("gallery"),
    importShared,
    chooseSpace,
    cancelSpaceChoice,
    retry,
    cancel,
    dismiss,
  };
}

export type DocumentImportViewModel = ReturnType<typeof useDocumentImportViewModel>;
