import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { DocumentOutboxEvent, Prisma } from '@prisma/client';
import type { RagConfig } from '../../config/index.js';
import { emitStructuredStageLog, redactSensitiveText } from '../../common/observability/index.js';
import { PrismaService } from '../../database/prisma.service.js';
import {
  buildOutboxRecordCreateInput,
  type RagAccessRuleSnapshot,
  type RagAccessTargetType,
  type RecordLifecycleEventInput,
} from './document-outbox.types.js';

export interface DocumentLifecycleVersionSnapshot {
  id: string;
  versionNo: number;
  storageKey: string;
  mimeType: string;
  checksum: string;
}

export interface DocumentLifecycleContext {
  version: DocumentLifecycleVersionSnapshot | null;
  accessRules: RagAccessRuleSnapshot[];
  languageHint: string | null;
}

const MAX_ERROR_LENGTH = 2000;

@Injectable()
export class DocumentOutboxService {
  private readonly logger = new Logger(DocumentOutboxService.name);
  private readonly defaultMaxAttempts: number;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() configService?: ConfigService,
  ) {
    this.defaultMaxAttempts = configService?.get<RagConfig>('rag')?.outbox.maxAttempts ?? 10;
  }

  /**
   * Appends a document lifecycle event row within the caller's database transaction so
   * rolled-back mutations never publish events and committed mutations never lose them (#223).
   */
  async recordLifecycleEvent(
    tx: Prisma.TransactionClient,
    input: RecordLifecycleEventInput,
  ): Promise<DocumentOutboxEvent> {
    const start = Date.now();
    const data = buildOutboxRecordCreateInput(input, this.defaultMaxAttempts);
    const created = await tx.documentOutboxEvent.create({ data });

    emitStructuredStageLog(this.logger, {
      stage: 'outbox_enqueue',
      durationMs: Date.now() - start,
      result: 'ok',
      requestId: data.requestId ?? null,
      message: `Enqueued ${data.eventType} outbox event`,
      meta: {
        outboxEventId: created.id,
        eventType: data.eventType,
        action: data.action,
        schoolId: data.schoolId,
        spaceId: data.spaceId,
        documentId: data.documentId,
        versionId: data.versionId,
        versionNo: data.versionNo,
        idempotencyKey: data.idempotencyKey,
      },
    });

    return created;
  }

  /**
   * Resolves a document's effective version (currentVersion or highest versionNo) and current
   * access rules inside the active transaction.
   */
  async loadDocumentLifecycleContext(
    tx: Prisma.TransactionClient,
    documentId: string,
  ): Promise<DocumentLifecycleContext> {
    const [doc, accessRules] = await Promise.all([
      tx.document.findUnique({
        where: { id: documentId },
        select: {
          space: { select: { language: true } },
          currentVersion: {
            select: { id: true, versionNo: true, storageKey: true, mimeType: true, checksum: true },
          },
          versions: {
            orderBy: { versionNo: 'desc' },
            take: 1,
            select: { id: true, versionNo: true, storageKey: true, mimeType: true, checksum: true },
          },
        },
      }),
      tx.documentAccess?.findMany
        ? tx.documentAccess.findMany({
            where: { documentId },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            select: { targetType: true, targetId: true },
          })
        : Promise.resolve([]),
    ]);

    return {
      version: doc?.currentVersion ?? doc?.versions?.[0] ?? null,
      accessRules: accessRules.map((rule) => ({
        type: rule.targetType as RagAccessTargetType,
        targetId: rule.targetId,
      })),
      languageHint: doc?.space?.language ?? null,
    };
  }

  /**
   * Resolves all active documents in a space inside the space-deletion transaction and emits
   * `space.deleted` outbox events atomically with the soft delete.
   */
  async recordSpaceDeletedEvents(
    tx: Prisma.TransactionClient,
    params: { spaceId: string; schoolId: string; languageHint?: string | null; requestId?: string | null },
  ): Promise<DocumentOutboxEvent[]> {
    const activeDocs = await tx.document.findMany({
      where: { spaceId: params.spaceId, deletedAt: null },
      select: {
        id: true,
        currentVersion: {
          select: { id: true, versionNo: true, storageKey: true, mimeType: true, checksum: true },
        },
        versions: {
          orderBy: { versionNo: 'desc' },
          take: 1,
          select: { id: true, versionNo: true, storageKey: true, mimeType: true, checksum: true },
        },
      },
    });

    if (activeDocs.length === 0) {
      const event = await this.recordLifecycleEvent(tx, {
        eventType: 'space.deleted',
        schoolId: params.schoolId,
        spaceId: params.spaceId,
        documentId: null,
        versionId: null,
        versionNo: null,
        languageHint: params.languageHint ?? null,
        requestId: params.requestId,
      });
      return [event];
    }

    const events: DocumentOutboxEvent[] = [];
    for (const doc of activeDocs) {
      const version = doc.currentVersion ?? doc.versions?.[0] ?? null;
      const event = await this.recordLifecycleEvent(tx, {
        eventType: 'space.deleted',
        schoolId: params.schoolId,
        spaceId: params.spaceId,
        documentId: doc.id,
        versionId: version?.id ?? null,
        versionNo: version?.versionNo ?? null,
        storageKey: version?.storageKey ?? null,
        mimeType: version?.mimeType ?? null,
        checksum: version?.checksum ?? null,
        languageHint: params.languageHint ?? null,
        requestId: params.requestId,
      });
      events.push(event);
    }
    return events;
  }

  /**
   * Atomically claims due pending rows or expired processing leases using `FOR UPDATE SKIP LOCKED`
   * so concurrent workers or restarted instances never double-claim an active event.
   */
  async claimPendingBatch(
    limit: number,
    leaseTimeoutMs: number,
    workerId: string,
  ): Promise<DocumentOutboxEvent[]> {
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
    const safeLeaseMs = Math.max(10, Math.trunc(leaseTimeoutMs));

    return this.prisma.$transaction(async (tx) => {
      const now = new Date();
      const staleCutoff = new Date(now.getTime() - safeLeaseMs);

      const candidates = await tx.$queryRaw<{ id: string }[]>`
        SELECT e.id
        FROM document_outbox_events e
        WHERE (
          (e.status = 'pending' AND e.next_attempt_at <= ${now})
          OR (e.status = 'processing' AND (e.locked_at IS NULL OR e.locked_at <= ${staleCutoff}))
        )
        AND (
          e.document_id IS NULL
          OR NOT EXISTS (
            SELECT 1
            FROM document_outbox_events older
            WHERE older.document_id = e.document_id
              AND older.status IN ('pending', 'processing')
              AND (
                older.created_at < e.created_at
                OR (older.created_at = e.created_at AND older.id < e.id)
              )
          )
        )
        ORDER BY e.created_at ASC, e.id ASC
        LIMIT ${safeLimit}
        FOR UPDATE OF e SKIP LOCKED
      `;

      if (candidates.length === 0) {
        return [];
      }

      const ids = candidates.map((row) => row.id);
      await tx.documentOutboxEvent.updateMany({
        where: { id: { in: ids } },
        data: {
          status: 'processing',
          lockedAt: now,
          lockedBy: workerId,
        },
      });

      return tx.documentOutboxEvent.findMany({
        where: { id: { in: ids } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
    });
  }

  /** Marks an actively leased event as delivered & processed. */
  async markProcessed(id: string, workerId: string): Promise<boolean> {
    const result = await this.prisma.documentOutboxEvent.updateMany({
      where: { id, status: 'processing', lockedBy: workerId },
      data: {
        status: 'processed',
        processedAt: new Date(),
        lockedAt: null,
        lockedBy: null,
        lastError: null,
      },
    });
    return result.count > 0;
  }

  /** Releases a claimed event back to pending without incrementing attempts (used to preserve causal document order). */
  async releaseClaim(id: string, workerId: string, nextAttemptAt: Date): Promise<boolean> {
    const result = await this.prisma.documentOutboxEvent.updateMany({
      where: { id, status: 'processing', lockedBy: workerId },
      data: {
        status: 'pending',
        nextAttemptAt,
        lockedAt: null,
        lockedBy: null,
      },
    });
    return result.count > 0;
  }

  /** Records a failed delivery attempt with exponential backoff or dead-letter transition. */
  async markRetryOrDeadLetter(
    event: Pick<DocumentOutboxEvent, 'id' | 'attempts' | 'maxAttempts'>,
    workerId: string,
    reason: string,
    options: { retryDelayMs: number; terminal?: boolean },
  ): Promise<{ status: 'pending' | 'dead_letter'; attempts: number; nextAttemptAt: Date | null }> {
    const nextAttempts = event.attempts + 1;
    const isDeadLetter = Boolean(options.terminal) || nextAttempts >= event.maxAttempts;
    const safeError = redactSensitiveText(reason).slice(0, MAX_ERROR_LENGTH);
    const nextAttemptAt = isDeadLetter ? null : new Date(Date.now() + Math.max(0, options.retryDelayMs));

    if (isDeadLetter) {
      await this.prisma.documentOutboxEvent.updateMany({
        where: { id: event.id, status: 'processing', lockedBy: workerId },
        data: {
          status: 'dead_letter',
          attempts: nextAttempts,
          lockedAt: null,
          lockedBy: null,
          lastError: safeError,
        },
      });
      return { status: 'dead_letter', attempts: nextAttempts, nextAttemptAt: null };
    }

    const scheduledAt = nextAttemptAt!;
    await this.prisma.documentOutboxEvent.updateMany({
      where: { id: event.id, status: 'processing', lockedBy: workerId },
      data: {
        status: 'pending',
        attempts: nextAttempts,
        nextAttemptAt: scheduledAt,
        lockedAt: null,
        lockedBy: null,
        lastError: safeError,
      },
    });
    return { status: 'pending', attempts: nextAttempts, nextAttemptAt: scheduledAt };
  }
}
