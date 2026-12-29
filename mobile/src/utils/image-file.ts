/** Image types accepted by `POST /documents/spaces/:spaceId/upload-image`. */
export type UploadImageMime = "image/jpeg" | "image/png" | "image/heic";

const MIME_BY_EXTENSION: Record<string, UploadImageMime> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  heic: "image/heic",
  heif: "image/heic",
};

const MIME_ALIASES: Record<string, UploadImageMime> = {
  "image/jpeg": "image/jpeg",
  "image/jpg": "image/jpeg",
  "image/png": "image/png",
  "image/heic": "image/heic",
  "image/heif": "image/heic",
};

const EXTENSION_BY_MIME: Record<UploadImageMime, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/heic": "heic",
};

function extensionOf(name: string | null | undefined): string | null {
  const match = name ? /\.([A-Za-z0-9]+)(?:[?#].*)?$/.exec(name) : null;
  return match ? match[1].toLowerCase() : null;
}

/**
 * Decides the file name and MIME type sent for a picked photo, or `null` if it
 * is not JPEG, PNG or HEIC/HEIF. The reported MIME type wins; the extension is
 * the fallback (a browser `File` can have an empty type for HEIC). The name's
 * extension is then rewritten to match, so name and type never disagree (e.g. an
 * iOS photo transcoded to JPEG but still named `IMG_0001.HEIC` is sent as
 * `IMG_0001.jpg`).
 */
export function resolveUploadImage(asset: {
  fileName?: string | null;
  uri: string;
  mimeType?: string | null;
}): { name: string; mimeType: UploadImageMime } | null {
  const rawMime = asset.mimeType?.split(";")[0]?.trim().toLowerCase();
  const fromMime = rawMime ? MIME_ALIASES[rawMime] : undefined;
  const ext = extensionOf(asset.fileName) ?? extensionOf(asset.uri);
  const mimeType = fromMime ?? (ext ? MIME_BY_EXTENSION[ext] : undefined);
  if (!mimeType) return null;

  const original = asset.fileName?.trim();
  const stem = original?.replace(/\.[^.]+$/, "");
  const base = stem && stem.length > 0 ? stem : `photo-${Date.now()}`;
  return { name: `${base}.${EXTENSION_BY_MIME[mimeType]}`, mimeType };
}
