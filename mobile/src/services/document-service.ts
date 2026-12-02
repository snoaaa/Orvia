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

export const documentService = {
  /**
   * Uploads one PDF into a space (`POST /documents/spaces/:spaceId/upload`,
   * `documents:manage`). Errors 400/403/409/413 carry the API message.
   */
  async uploadPdf(
    spaceId: string,
    file: PickedFile,
    options: {
      metadata?: UploadMetadata;
      onProgress?: (progress: UploadProgress) => void;
      signal?: AbortSignal;
    } = {},
  ): Promise<UploadedDocument> {
    return apiClient.upload<UploadedDocument>(
      `/documents/spaces/${encodeURIComponent(spaceId)}/upload`,
      buildUploadForm(file, options.metadata ?? {}),
      { onProgress: options.onProgress, signal: options.signal },
    );
  },
};
