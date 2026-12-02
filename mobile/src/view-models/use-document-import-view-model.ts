import { useImportController } from "./use-import-controller";
import { usePdfImport } from "./use-pdf-import-view-model";

/**
 * Import actions of the spaces screen (§4.1). One controller is shared by all
 * actions, so a single import runs at a time and one status is shown.
 */
export function useDocumentImportViewModel() {
  const controller = useImportController();
  const { importPdf } = usePdfImport(controller);

  return {
    canImport: controller.canImport,
    state: controller.state,
    isBusy: controller.isBusy,
    canRetry: controller.canRetry,
    importPdf,
    retry: controller.retry,
    cancel: controller.cancel,
    dismiss: controller.dismiss,
  };
}
