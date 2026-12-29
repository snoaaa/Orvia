import { MAX_UPLOAD_BYTES, type PickedFile } from "@/models/document";
import type { Space } from "@/models/space";
import type { SharedPdfFile } from "@/utils/shared-pdf";
import { documentService } from "@/services";
import * as DocumentPicker from "expo-document-picker";
import { useCallback } from "react";
import type { ImportController } from "./use-import-controller";

function isPdf(asset: DocumentPicker.DocumentPickerAsset): boolean {
  const mime = asset.mimeType?.split(";")[0]?.trim().toLowerCase();
  return (
    mime === "application/pdf" ||
    mime === "application/x-pdf" ||
    /\.pdf$/i.test(asset.name ?? "")
  );
}

function toPickedFile(asset: DocumentPicker.DocumentPickerAsset): PickedFile {
  const name = asset.name?.trim() || `document-${Date.now()}.pdf`;
  return {
    uri: asset.uri,
    name,
    mimeType: "application/pdf",
    size: asset.size,
    file: asset.file,
  };
}

/**
 * Picks one PDF from the device (file picker) and imports it into a space
 * (§4.1). Permission, progress, cancel and retry live in the shared controller.
 */
export function usePdfImport(controller: ImportController) {
  const { begin, release, fail, upload } = controller;

  const importPdf = useCallback(
    async (space: Space) => {
      if (!begin(space)) return;

      let result: DocumentPicker.DocumentPickerResult;
      try {
        result = await DocumentPicker.getDocumentAsync({
          type: "application/pdf",
          multiple: false,
          copyToCacheDirectory: true,
        });
      } catch {
        fail(space, "generic");
        return;
      }

      const asset = result.canceled ? null : result.assets[0];
      if (!asset) {
        release();
        return;
      }
      if (!isPdf(asset)) {
        fail(space, "invalidType", { fileName: asset.name, expected: "pdf" });
        return;
      }
      if (asset.size !== undefined && asset.size > MAX_UPLOAD_BYTES) {
        fail(space, "tooLarge", { fileName: asset.name });
        return;
      }
      await upload(space, toPickedFile(asset), documentService.uploadPdf);
    },
    [begin, release, fail, upload],
  );

  /** Imports a PDF shared from another app (#136): already checked and copied to the cache, so it only uploads. */
  const importSharedPdf = useCallback(
    async (space: Space, shared: SharedPdfFile) => {
      if (!begin(space)) return;
      await upload(
        space,
        { uri: shared.uri, name: shared.name, mimeType: shared.mimeType, size: shared.size },
        documentService.uploadPdf,
      );
    },
    [begin, upload],
  );

  return { importPdf, importSharedPdf };
}
