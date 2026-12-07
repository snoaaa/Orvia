import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { DocumentVersionStatus, Prisma } from '@prisma/client';
import { emitStructuredStageLog, getRequestId, sanitizeRequestId } from '../../common/observability/index.js';
import { PrismaService } from '../../database/prisma.service.js';
import { audienceOf, documentManagerIds } from '../utils/document-audience.util.js';
import { DOCUMENT_SYNC } from './document-access.service.js';

/**
 * The statuses a version may move to from each status (#112):
 * pending → ocr (images and scanned files only) → segmentation → indexing → available,
 * error from any step before available, and error → pending to process the version again.
 * 'available' is final: a new file is a new version.
 */
export const ALLOWED_STATUS_CHANGES: Record<DocumentVersionStatus, readonly DocumentVersionStatus[]> = {
  pending: ['ocr', 'segmentation', 'error'],
  ocr: ['segmentation', 'error'],
  segmentation: ['indexing', 'error'],
  indexing: ['available', 'error'],
  available: [],
  error: ['pending'],
};

/** Processing job status matching each version status. */
const JOB_STATUS: Record<DocumentVersionStatus, string> = {
  pending: 'pending',
  ocr: 'in_progress',
  segmentation: 'in_progress',
  indexing: 'in_progress',
  available: 'completed',
  error: 'failed',
};

const STEPS: readonly DocumentVersionStatus[] = ['ocr', 'segmentation', 'indexing'];

/** Longest failure reason kept (the column is TEXT; reasons come from processing code). */
const MAX_REASON_LENGTH = 2000;

export interface StatusUpdateOptions {
  expectedDocumentId?: string;
  durationMs?: number | null;
  ocrConfidence?: number | null;
  pageCount?: number | null;
  chunkCount?: number | null;
  requestId?: string | null;
  jobId?: string | null;
}

export interface StatusChangeResult {
  versionId: string;
  documentId: string;
  from: DocumentVersionStatus;
  status: DocumentVersionStatus;
  statusError: string | null;
  statusChangedAt: Date;
  /** Readers told by a sync change that the document appeared (its first available version). */
  readersNotified: number;
}

/**
 * The only way to change the processing status of a document version (#112). Called by the processing
 * pipeline at each step (and by the dev-only simulation route until the pipeline exists).
 * Each change is checked against the pipeline order, stored with its time, mirrored on the version's latest
 * processing job, and, when a document gets its first available version, announced to its readers' phones.
 */
@Injectable()
export class DocumentProcessingStatusService {
  private readonly logger = new Logger(DocumentProcessingStatusService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Moves `versionId` to `status`. `reason` is required for 'error' and ignored otherwise.
   * Stores optional duration, OCR confidence, page count, and chunk count onto the latest processing job
   * (and updates `DocumentVersion.pageCount` when provided).
   * Setting the non-error status the version already has is idempotent and refreshes telemetry if passed.
   * @throws NotFoundException unknown version; BadRequestException 'error' without a reason or mismatched documentId;
   *   ConflictException a change the pipeline order does not allow.
   */
  async setStatus(
    versionId: string,
    status: DocumentVersionStatus,
    reason?: string,
    options?: StatusUpdateOptions,
  ): Promise<StatusChangeResult> {
    const cleanReason = reason?.trim().slice(0, MAX_REASON_LENGTH);
    if (status === 'error' && !cleanReason) {
      throw new BadRequestException("A reason is required when a version's processing fails");
    }

    const requestId = sanitizeRequestId(options?.requestId ?? getRequestId());
    const result = await this.prisma.$transaction(async (tx) => {
      // Lock the version: two workers reporting at the same time are applied one after the other.
      const rows = await tx.$queryRaw<{ status: DocumentVersionStatus }[]>`
        SELECT status FROM document_versions WHERE id = ${versionId} FOR UPDATE`;
      if (rows.length === 0) throw new NotFoundException(`Document version ${versionId} not found`);
      const from = rows[0].status;

      const version = await tx.documentVersion.findUniqueOrThrow({
        where: { id: versionId },
        select: { documentId: true, statusError: true, statusChangedAt: true },
      });
      if (options?.expectedDocumentId && version.documentId !== options.expectedDocumentId) {
        throw new BadRequestException('documentId does not match the target document version');
      }

      const normalizedPageCount = normalizeOptionalInt(options?.pageCount);
      const unchanged = { versionId, documentId: version.documentId, from, readersNotified: 0 };
      if (from === status && status !== 'error') {
        if (hasTelemetryUpdate(options)) {
          const now = new Date();
          if (normalizedPageCount !== undefined) {
            await tx.documentVersion.update({
              where: { id: versionId },
              data: { pageCount: normalizedPageCount },
            });
          }
          await this.updateJob(tx, versionId, status, version.statusError, now, options);
        }
        return { ...unchanged, status, statusError: version.statusError, statusChangedAt: version.statusChangedAt };
      }
      if (!ALLOWED_STATUS_CHANGES[from].includes(status)) {
        throw new ConflictException(`A version cannot go from '${from}' to '${status}'`);
      }

      const now = new Date();
      const statusError = status === 'error' ? cleanReason! : null;
      await tx.documentVersion.update({
        where: { id: versionId },
        data: {
          status,
          statusError,
          statusChangedAt: now,
          ...(normalizedPageCount !== undefined ? { pageCount: normalizedPageCount } : {}),
        },
      });
      await this.updateJob(tx, versionId, status, statusError, now, options);
      const readersNotified = status === 'available' ? await this.announceFirstAvailable(tx, version.documentId, versionId) : 0;

      this.logger.log(`Version ${versionId}: ${from} -> ${status}${statusError ? ` (${statusError})` : ''}`);
      return { ...unchanged, status, statusError, statusChangedAt: now, readersNotified };
    });

    emitStructuredStageLog(this.logger, {
      stage: 'rag_status_callback',
      durationMs: normalizeOptionalInt(options?.durationMs) ?? 0,
      result: status === 'error' ? 'failed' : 'ok',
      requestId,
      message: `Version ${versionId} status=${result.status} (${result.from} -> ${result.status})`,
      meta: {
        documentId: result.documentId,
        versionId: result.versionId,
        jobId: options?.jobId ?? undefined,
        from: result.from,
        status: result.status,
        pageCount: normalizeOptionalInt(options?.pageCount),
        chunkCount: normalizeOptionalInt(options?.chunkCount),
        ocrConfidence: normalizeOptionalConfidence(options?.ocrConfidence),
        readersNotified: result.readersNotified,
      },
    });

    return result;
  }

  /** Mirrors the change and optional stage telemetry on the latest processing job of the version, if any. */
  private async updateJob(
    tx: Prisma.TransactionClient,
    versionId: string,
    status: DocumentVersionStatus,
    error: string | null,
    now: Date,
    options?: StatusUpdateOptions,
  ): Promise<void> {
    const job = await tx.processingJob.findFirst({ where: { versionId }, orderBy: { createdAt: 'desc' } });
    if (!job) return;
    const finished = status === 'available' || status === 'error';
    // Processing again (error -> pending) is a new run: its duration and counts reset for the fresh attempt.
    const restarted = status === 'pending';

    const explicitDurationMs = normalizeOptionalInt(options?.durationMs);
    const ocrConfidence = normalizeOptionalConfidence(options?.ocrConfidence);
    const pageCount = normalizeOptionalInt(options?.pageCount);
    const chunkCount = normalizeOptionalInt(options?.chunkCount);

    await tx.processingJob.update({
      where: { id: job.id },
      data: {
        status: JOB_STATUS[status],
        error,
        ...(STEPS.includes(status) ? { step: status } : {}),
        ...(restarted
          ? { startedAt: now, durationMs: 0, pageCount: 0, chunkCount: 0, ocrConfidence: 1.0 }
          : {}),
        ...(explicitDurationMs !== undefined
          ? { durationMs: explicitDurationMs }
          : finished
            ? { durationMs: Math.max(0, now.getTime() - job.startedAt.getTime()) }
            : {}),
        ...(ocrConfidence !== undefined ? { ocrConfidence } : {}),
        ...(pageCount !== undefined ? { pageCount } : {}),
        ...(chunkCount !== undefined ? { chunkCount } : {}),
      },
    });
  }

  /**
   * Readers only see a document once a version is available (#111). When this is its first available
   * version, the readers its rules reach get an 'insert' sync change, like a new publication (#110).
   */
  private async announceFirstAvailable(tx: Prisma.TransactionClient, documentId: string, versionId: string): Promise<number> {
    const doc = await tx.document.findUnique({
      where: { id: documentId },
      select: {
        deletedAt: true,
        space: { select: { schoolId: true, deletedAt: true } },
        access: { select: { targetType: true, roleId: true, groupId: true, userId: true } },
      },
    });
    if (!doc || doc.deletedAt || doc.space.deletedAt || doc.access.length === 0) return 0;
    const earlier = await tx.documentVersion.count({ where: { documentId, status: 'available', id: { not: versionId } } });
    if (earlier > 0) return 0;

    const schoolId = doc.space.schoolId;
    const readers = await audienceOf(tx, schoolId, doc.access);
    const managers = await documentManagerIds(tx, schoolId, [...readers]);
    const userIds = [...readers].filter((id) => !managers.has(id));
    if (userIds.length > 0) {
      await tx.syncChange.createMany({
        data: userIds.map((userId) => ({
          userId,
          entityType: DOCUMENT_SYNC.entityType,
          entityId: documentId,
          operation: DOCUMENT_SYNC.gained,
        })),
      });
    }
    return userIds.length;
  }
}

function normalizeOptionalInt(value: number | null | undefined): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.max(0, Math.round(value));
}

function normalizeOptionalConfidence(value: number | null | undefined): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.min(1, Math.max(0, value));
}

function hasTelemetryUpdate(options?: StatusUpdateOptions): boolean {
  if (!options) return false;
  return (
    options.durationMs !== undefined && options.durationMs !== null ||
    options.ocrConfidence !== undefined && options.ocrConfidence !== null ||
    options.pageCount !== undefined && options.pageCount !== null ||
    options.chunkCount !== undefined && options.chunkCount !== null
  );
}
