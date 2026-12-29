import type { Space } from "@/models/space";
import type { SharedPdfFile } from "@/utils/shared-pdf";
import { useCallback, useEffect, useRef, useState } from "react";
import { useImportController } from "./use-import-controller";
import { usePdfImport } from "./use-pdf-import-view-model";
import { usePhotoImport } from "./use-photo-import-view-model";
import type { SharedImportOutcome } from "./shared-pdf-context";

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
 * copy in the cache can be deleted: after a success, a cancel (space picker or upload), a dismissal or an error that
 * retrying cannot fix. After an error that Retry can fix, the copy is kept until Retry or Dismiss.
 */
export function useDocumentImportViewModel(options: {
  spaceId?: string;
  spaceName?: string;
  onImported?: () => void;
  onSharedFinished?: (outcome: SharedImportOutcome) => void;
}) {
  const controller = useImportController({ onImported: options.onImported });
  const { importPdf, importSharedPdf } = usePdfImport(controller);
  const { takePhoto, pickFromGallery } = usePhotoImport(controller);
  const [pendingAction, setPendingAction] = useState<PendingAction | null>(null);

  const cleanSpaceId = options.spaceId?.trim() || undefined;

  // The shared file being imported, and whether its upload already started (to tell a cancel from "not started").
  const sharedFileRef = useRef<SharedPdfFile | null>(null);
  const sharedStartedRef = useRef(false);
  const onSharedFinishedRef = useRef(options.onSharedFinished);
  useEffect(() => {
    onSharedFinishedRef.current = options.onSharedFinished;
  });

  const finishShared = useCallback((outcome: SharedImportOutcome) => {
    sharedFileRef.current = null;
    sharedStartedRef.current = false;
    onSharedFinishedRef.current?.(outcome);
  }, []);

  const { state, canRetry } = controller;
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
      if (!controller.canImport || controller.isBusy) return;
      if (cleanSpaceId) {
        void run(action, { id: cleanSpaceId, name: options.spaceName?.trim() ?? "" });
      } else {
        setPendingAction(action);
      }
    },
    [controller.canImport, controller.isBusy, cleanSpaceId, options.spaceName, run],
  );

  /** Imports a PDF shared from another app. Returns false when it cannot start now (busy or not allowed). */
  const importShared = useCallback(
    (file: SharedPdfFile): boolean => {
      if (!controller.canImport || controller.isBusy || sharedFileRef.current) return false;
      sharedFileRef.current = file;
      sharedStartedRef.current = false;
      start("shared");
      return true;
    },
    [controller.canImport, controller.isBusy, start],
  );

  const chooseSpace = useCallback(
    (space: Space) => {
      const action = pendingAction;
      setPendingAction(null);
      if (action) void run(action, space);
    },
    [pendingAction, run],
  );

  const cancelSpaceChoice = useCallback(() => {
    const wasShared = pendingAction === "shared";
    setPendingAction(null);
    // The user gave up before choosing a space: the shared copy is not needed any more.
    if (wasShared) finishShared({ status: "cancelled" });
  }, [pendingAction, finishShared]);

  return {
    canImport: controller.canImport,
    state: controller.state,
    isBusy: controller.isBusy,
    canRetry: controller.canRetry,
    isChoosingSpace: pendingAction !== null,
    importPdf: () => start("pdf"),
    takePhoto: () => start("camera"),
    pickFromGallery: () => start("gallery"),
    importShared,
    chooseSpace,
    cancelSpaceChoice,
    retry: controller.retry,
    cancel: controller.cancel,
    dismiss: controller.dismiss,
  };
}

export type DocumentImportViewModel = ReturnType<typeof useDocumentImportViewModel>;
