import type { Space } from "@/models/space";
import { useCallback, useState } from "react";
import { useImportController } from "./use-import-controller";
import { usePdfImport } from "./use-pdf-import-view-model";
import { usePhotoImport } from "./use-photo-import-view-model";

export type ImportAction = "pdf" | "camera" | "gallery";

/**
 * Import actions of the documents browser (§4.1): PDF, take a photo, choose
 * from the gallery. One controller is shared by all of them, so a single import
 * runs at a time and one status is shown.
 *
 * With a `spaceId` (the "Filtered by" chip) the file goes into that space.
 * Without one, the space picker opens first (`isChoosingSpace`) and the import
 * starts when `chooseSpace` is called. `onImported` refreshes the list.
 */
export function useDocumentImportViewModel(options: {
  spaceId?: string;
  spaceName?: string;
  onImported?: () => void;
}) {
  const controller = useImportController({ onImported: options.onImported });
  const { importPdf } = usePdfImport(controller);
  const { takePhoto, pickFromGallery } = usePhotoImport(controller);
  const [pendingAction, setPendingAction] = useState<ImportAction | null>(null);

  const cleanSpaceId = options.spaceId?.trim() || undefined;

  const run = useCallback(
    (action: ImportAction, space: Space) => {
      if (action === "pdf") return importPdf(space);
      if (action === "camera") return takePhoto(space);
      return pickFromGallery(space);
    },
    [importPdf, takePhoto, pickFromGallery],
  );

  const start = useCallback(
    (action: ImportAction) => {
      if (!controller.canImport || controller.isBusy) return;
      if (cleanSpaceId) {
        void run(action, { id: cleanSpaceId, name: options.spaceName?.trim() ?? "" });
      } else {
        setPendingAction(action);
      }
    },
    [controller.canImport, controller.isBusy, cleanSpaceId, options.spaceName, run],
  );

  const chooseSpace = useCallback(
    (space: Space) => {
      const action = pendingAction;
      setPendingAction(null);
      if (action) void run(action, space);
    },
    [pendingAction, run],
  );

  const cancelSpaceChoice = useCallback(() => setPendingAction(null), []);

  return {
    canImport: controller.canImport,
    state: controller.state,
    isBusy: controller.isBusy,
    canRetry: controller.canRetry,
    isChoosingSpace: pendingAction !== null,
    importPdf: () => start("pdf"),
    takePhoto: () => start("camera"),
    pickFromGallery: () => start("gallery"),
    chooseSpace,
    cancelSpaceChoice,
    retry: controller.retry,
    cancel: controller.cancel,
    dismiss: controller.dismiss,
  };
}

export type DocumentImportViewModel = ReturnType<typeof useDocumentImportViewModel>;
