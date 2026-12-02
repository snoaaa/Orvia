import { MAX_UPLOAD_BYTES, type PickedFile } from "@/models/document";
import type { Space } from "@/models/space";
import { documentService } from "@/services";
import { resolveUploadImage } from "@/utils/image-file";
import * as ImagePicker from "expo-image-picker";
import { useCallback } from "react";
import type { ImportController } from "./use-import-controller";

/** `quality: 1` keeps full detail for OCR; iOS gets JPEG instead of HEIC where it can. */
const PICKER_OPTIONS: ImagePicker.ImagePickerOptions = {
  mediaTypes: ["images"],
  allowsMultipleSelection: false,
  allowsEditing: false,
  quality: 1,
  preferredAssetRepresentationMode:
    ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Compatible,
};

/**
 * Takes a photo or picks one from the gallery and imports it into a space
 * (§4.1, §9). On web both actions open the browser file dialog (on a phone
 * browser the camera one opens the camera). Permission, progress, cancel and
 * retry live in the shared controller.
 */
export function usePhotoImport(controller: ImportController) {
  const { begin, release, fail, upload } = controller;

  const importAsset = useCallback(
    async (space: Space, result: ImagePicker.ImagePickerResult) => {
      const asset = result.canceled ? null : result.assets[0];
      if (!asset) {
        release();
        return;
      }
      const resolved = resolveUploadImage(asset);
      const fileName = resolved?.name ?? asset.fileName ?? undefined;
      if (!resolved) {
        fail(space, "invalidType", { fileName, expected: "image" });
        return;
      }
      if (asset.fileSize !== undefined && asset.fileSize > MAX_UPLOAD_BYTES) {
        fail(space, "tooLarge", { fileName });
        return;
      }
      const file: PickedFile = {
        uri: asset.uri,
        name: resolved.name,
        mimeType: resolved.mimeType,
        size: asset.fileSize,
        file: asset.file,
      };
      await upload(space, file, documentService.uploadImage);
    },
    [release, fail, upload],
  );

  const takePhoto = useCallback(
    async (space: Space) => {
      if (!begin(space)) return;
      let result: ImagePicker.ImagePickerResult;
      try {
        const permission = await ImagePicker.requestCameraPermissionsAsync();
        if (!permission.granted) {
          fail(space, "cameraDenied");
          return;
        }
        result = await ImagePicker.launchCameraAsync(PICKER_OPTIONS);
      } catch {
        fail(space, "generic");
        return;
      }
      await importAsset(space, result);
    },
    [begin, fail, importAsset],
  );

  const pickFromGallery = useCallback(
    async (space: Space) => {
      if (!begin(space)) return;
      let result: ImagePicker.ImagePickerResult;
      try {
        result = await ImagePicker.launchImageLibraryAsync(PICKER_OPTIONS);
      } catch {
        fail(space, "generic");
        return;
      }
      await importAsset(space, result);
    },
    [begin, fail, importAsset],
  );

  return { takePhoto, pickFromGallery };
}
