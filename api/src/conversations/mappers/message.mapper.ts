import type { DocumentVersionStatus, Prisma } from '@prisma/client';
import {
  type CitationUnavailableReason,
  CitationZoneEntity,
  MessageCitationEntity,
} from '../entities/message-citation.entity.js';
import { MessageEntity } from '../entities/message.entity.js';
import { normalizeGenerationStatus } from '../utils/generation-status.util.js';
import { omitRollingSummary } from '../utils/rolling-summary.util.js';

export interface RawMessageReference {
  id: string;
  marker: number;
  documentVersionId: string;
  pageOrImageId: string;
  excerpt: string;
  coordinates: string | null;
  documentVersion: {
    id: string;
    documentId: string;
    versionNo: number;
    status: DocumentVersionStatus;
    document: {
      title: string;
      deletedAt: Date | null;
    };
  };
}

export interface RawMessage {
  id: string;
  conversationId: string;
  role: string;
  content: string;
  modelUsed?: string | null;
  parameters?: Prisma.JsonValue | Record<string, unknown> | null;
  status?: string | null;
  notEnoughEvidence?: boolean | null;
  authSnapshot?: Prisma.JsonValue | Record<string, unknown> | null;
  references?: RawMessageReference[];
  createdAt?: Date;
  updatedAt?: Date;
}

export interface MessageReadOptions {
  /** Include stored `authSnapshot` JSON in the mapped entity (restricted to admin monitoring). */
  includeAuthSnapshot?: boolean;
  /**
   * Document IDs visible to the caller (#127). When provided, any citation pointing to a document outside
   * this set is marked `available: false` even if the underlying row has not been deleted.
   */
  visibleDocumentIds?: ReadonlySet<string>;
  /**
   * Documents the caller keeps access to while their version is processed again (#279). Without it, a source
   * outside `visibleDocumentIds` is never said to be re-indexing: the caller may have lost it.
   */
  grantedDocumentIds?: ReadonlySet<string>;
}

const PROCESSING_STATUSES: ReadonlySet<DocumentVersionStatus> = new Set(['pending', 'ocr', 'segmentation', 'indexing']);

/** Whether the cited version of a live document is being processed (again). */
export function isSourceProcessing(version: RawMessageReference['documentVersion']): boolean {
  return version.document.deletedAt === null && PROCESSING_STATUSES.has(version.status);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

const isFraction = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;

/**
 * Reads the stored zone of a citation (`{"x","y","width","height"}`, fractions of the page). Anything else,
 * such as older pixel coordinates or a zone that leaves the page, gives null: a client must never draw a
 * zone it cannot place.
 */
export function parseCitationZone(stored: string | null | undefined): CitationZoneEntity | null {
  if (!stored) return null;
  let value: unknown;
  try {
    value = JSON.parse(stored);
  } catch {
    return null;
  }
  const zone = asRecord(value);
  if (!zone) return null;
  const { x, y, width, height } = zone;
  if (!isFraction(x) || !isFraction(y) || !isFraction(width) || !isFraction(height)) return null;
  // A little tolerance for rounding (0.1 + 0.9 is 1.0000000000000002 in floating point).
  if (width === 0 || height === 0 || x + width > 1 + 1e-9 || y + height > 1 + 1e-9) return null;
  return new CitationZoneEntity({ x, y, width, height });
}

export class MessageMapper {
  static toCitationEntity(ref: RawMessageReference, options?: MessageReadOptions): MessageCitationEntity {
    const documentId = ref.documentVersion.documentId;
    const available =
      ref.documentVersion.document.deletedAt === null &&
      ref.documentVersion.status === 'available' &&
      (options?.visibleDocumentIds === undefined || options.visibleDocumentIds.has(documentId));
    const reindexing =
      isSourceProcessing(ref.documentVersion) &&
      (options?.visibleDocumentIds === undefined || options.grantedDocumentIds?.has(documentId) === true);
    const unavailableReason: CitationUnavailableReason | null = available ? null : reindexing ? 'reindexing' : 'removed';
    return new MessageCitationEntity({
      id: ref.id,
      marker: ref.marker,
      documentId,
      versionId: ref.documentVersionId,
      documentName: ref.documentVersion.document.title,
      versionNumber: ref.documentVersion.versionNo,
      pageOrImageId: ref.pageOrImageId,
      excerpt: ref.excerpt,
      zone: parseCitationZone(ref.coordinates),
      available,
      unavailableReason,
    });
  }

  static toEntity(raw: RawMessage, options?: MessageReadOptions): MessageEntity {
    const notEnoughEvidence = Boolean(raw.notEnoughEvidence);
    const authSnapshot = options?.includeAuthSnapshot ? asRecord(raw.authSnapshot) : null;
    return new MessageEntity({
      id: raw.id,
      conversationId: raw.conversationId,
      role: raw.role,
      content: raw.content,
      modelUsed: raw.modelUsed || 'default',
      // The rolling summary is private to the conversation (#251): answers saved before it moved to the
      // conversation may still carry it, so it is dropped here as well.
      parameters: omitRollingSummary(asRecord(raw.parameters)),
      // Same rule as the status route (#122): legacy values such as 'completed' are given in the contract's
      // states, and a missing or unknown status is 'pending' (an answer is never claimed final by mistake).
      status: normalizeGenerationStatus(raw.status),
      notEnoughEvidence,
      // "Not enough evidence" answers have no sources, whatever was stored.
      citations: notEnoughEvidence
        ? []
        : [...(raw.references ?? [])]
            .sort((a, b) => a.marker - b.marker)
            .map((ref) => MessageMapper.toCitationEntity(ref, options)),
      createdAt: raw.createdAt || new Date(),
      updatedAt: raw.updatedAt || new Date(),
      // #126: only monitoring reads expose the stored access snapshot; user chat responses omit it.
      ...(authSnapshot ? { authSnapshot } : {}),
    });
  }

  /** The answer to a question that was just asked: no content or citations until it is generated. */
  static pendingAnswer(id: string, conversationId: string, now: Date = new Date()): MessageEntity {
    return new MessageEntity({
      id,
      conversationId,
      role: 'assistant',
      content: '',
      modelUsed: 'default',
      parameters: null,
      status: 'pending',
      notEnoughEvidence: false,
      citations: [],
      createdAt: now,
      updatedAt: now,
    });
  }
}
