import type { DocumentVersionStatus, Prisma } from '@prisma/client';
import { CitationZoneEntity, MessageCitationEntity } from '../entities/message-citation.entity.js';
import { MessageEntity } from '../entities/message.entity.js';
import { normalizeGenerationStatus } from '../utils/generation-status.util.js';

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
    return new MessageCitationEntity({
      id: ref.id,
      marker: ref.marker,
      documentId: ref.documentVersion.documentId,
      versionId: ref.documentVersionId,
      documentName: ref.documentVersion.document.title,
      versionNumber: ref.documentVersion.versionNo,
      pageOrImageId: ref.pageOrImageId,
      excerpt: ref.excerpt,
      zone: parseCitationZone(ref.coordinates),
      available:
        ref.documentVersion.document.deletedAt === null &&
        ref.documentVersion.status === 'available' &&
        (options?.visibleDocumentIds === undefined || options.visibleDocumentIds.has(ref.documentVersion.documentId)),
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
      parameters: asRecord(raw.parameters),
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
