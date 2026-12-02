import { useImportController } from "./use-import-controller";
import { usePdfImport } from "./use-pdf-import-view-model";
import { usePhotoImport } from "./use-photo-import-view-model";

/**
 * Import actions of the spaces screen (§4.1): PDF, take a photo, choose from
 * the gallery. One controller is shared by all of them, so a single import runs
 * at a time and one status is shown.
 */
export function useDocumentImportViewModel() {
  const controller = useImportController();
  const { importPdf } = usePdfImport(controller);
  const { takePhoto, pickFromGallery } = usePhotoImport(controller);

  return {
    canImport: controller.canImport,
    state: controller.state,
    isBusy: controller.isBusy,
    canRetry: controller.canRetry,
    importPdf,
    takePhoto,
    pickFromGallery,
    retry: controller.retry,
    cancel: controller.cancel,
    dismiss: controller.dismiss,
  };
}
