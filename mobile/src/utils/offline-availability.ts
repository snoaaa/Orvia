/**
 * Pure rules for "is this source / answer available offline" (#290). No Expo import, so they run under
 * `node --test`.
 *
 * A reference is available offline only when the exact document version it cites is downloaded on this
 * device: same document AND same version id. Having another version of the document does not count, and a
 * reference the server marks unavailable never counts.
 */

/** Downloaded documents of the signed-in user: document id -> id of the stored version. */
export type DownloadedVersions = ReadonlyMap<string, string>;

export interface OfflineReferenceLike {
  documentId: string;
  versionId: string;
  /** False when the source was removed or is being re-indexed (#279). Missing means available. */
  available?: boolean;
}

export function buildDownloadedVersions(
  documents: readonly { documentId: string; versionId: string }[],
): DownloadedVersions {
  const index = new Map<string, string>();
  for (const doc of documents) {
    if (doc.documentId && doc.versionId) index.set(doc.documentId, doc.versionId);
  }
  return index;
}

export function isReferenceAvailableOffline(
  reference: OfflineReferenceLike,
  downloaded: DownloadedVersions,
): boolean {
  if (reference.available === false) return false;
  if (!reference.documentId || !reference.versionId) return false;
  return downloaded.get(reference.documentId) === reference.versionId;
}

/**
 * - `available`: it has references and every one is downloaded.
 * - `partial`: some references are downloaded, some are not.
 * - `unavailable`: it has references and none is downloaded.
 * - `no_references`: nothing to check. The answer text may be stored, but no claim is made about sources.
 */
export type AnswerOfflineStatus = "available" | "partial" | "unavailable" | "no_references";

export function answerOfflineStatus(
  references: readonly OfflineReferenceLike[],
  downloaded: DownloadedVersions,
): AnswerOfflineStatus {
  if (references.length === 0) return "no_references";
  const availableCount = references.filter((ref) => isReferenceAvailableOffline(ref, downloaded)).length;
  if (availableCount === references.length) return "available";
  return availableCount === 0 ? "unavailable" : "partial";
}
