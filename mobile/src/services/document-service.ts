import type {
  PickedFile,
  UploadedDocument,
  UploadMetadata,
} from "@/models/document";
import { apiClient, type UploadProgress } from "./api";

function buildUploadForm(file: PickedFile, metadata: UploadMetadata): FormData {
  const form = new FormData();
  if (file.file) {
    // Web: send the browser File itself.
    form.append("file", file.file, file.name);
  } else {
    // React Native: FormData reads the file from its uri.
    form.append("file", {
      uri: file.uri,
      name: file.name,
      type: file.mimeType,
    } as unknown as Blob);
  }
  if (metadata.title) form.append("title", metadata.title);
  if (metadata.author) form.append("author", metadata.author);
  if (metadata.tags?.length) form.append("tags", metadata.tags.join(","));
  return form;
}

interface UploadOptions {
  metadata?: UploadMetadata;
  onProgress?: (progress: UploadProgress) => void;
  signal?: AbortSignal;
}

function uploadTo(
  endpoint: "upload" | "upload-image",
  spaceId: string,
  file: PickedFile,
  options: UploadOptions,
): Promise<UploadedDocument> {
  return apiClient.upload<UploadedDocument>(
    `/documents/spaces/${encodeURIComponent(spaceId)}/${endpoint}`,
    buildUploadForm(file, options.metadata ?? {}),
    { onProgress: options.onProgress, signal: options.signal },
  );
}

export const documentService = {
  /**
   * Uploads one PDF into a space (`POST /documents/spaces/:spaceId/upload`,
   * `documents:manage`). Errors 400/403/409/413 carry the API message.
   */
  uploadPdf(
    spaceId: string,
    file: PickedFile,
    options: UploadOptions = {},
  ): Promise<UploadedDocument> {
    return uploadTo("upload", spaceId, file, options);
  },

  /**
   * Uploads one photo (JPEG, PNG or HEIC) into a space
   * (`POST /documents/spaces/:spaceId/upload-image`, `documents:manage`).
   * The API queues OCR. Errors 400/403/409/413 carry the API message.
   */
  uploadImage(
    spaceId: string,
    file: PickedFile,
    options: UploadOptions = {},
  ): Promise<UploadedDocument> {
    return uploadTo("upload-image", spaceId, file, options);
  },
};
