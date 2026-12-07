import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import type { AuthenticatedUser } from '../../auth/types/authenticated-user.js';
import { assertSchoolAccess } from '../../auth/utils/school-scope.util.js';
import { emitStructuredStageLog, getRequestId, sanitizeRequestId } from '../../common/observability/index.js';
import type { RagConfig } from '../../config/index.js';
import { PrismaService } from '../../database/prisma.service.js';
import type { SpaceIndexingScope, TriggerSpaceIndexingDto } from '../dto/index.js';
import { SpaceIndexingTriggerResultEntity } from '../entities/index.js';
import { determineInitialProcessingStep } from '../utils/magic-bytes.util.js';
import { DocumentOutboxDispatcher } from './document-outbox.dispatcher.js';
import { DocumentOutboxService } from './document-outbox.service.js';
import { normalizeLanguageHint, type RagAccessTargetType } from './document-outbox.types.js';

@Injectable()
export class SpaceIndexingTriggerService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(SpaceIndexingTriggerService.name);
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private activeSweepPromise: Promise<number> | null = null;
  private shuttingDown = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly outbox: DocumentOutboxService,
    @Optional() private readonly outboxDispatcher?: DocumentOutboxDispatcher,
    @Optional() private readonly configService?: ConfigService,
  ) {}

  private getSweepSettings() {
    const rag = this.configService?.get<RagConfig>('rag');
    return {
      ragUrlConfigured: Boolean(rag?.url ?? process.env.RAG_URL?.trim()),
      scheduledSweepEnabled:
        rag?.spaceTrigger.scheduledSweepEnabled ?? process.env.RAG_SPACE_REINDEX_SWEEP_ENABLED === 'true',
      sweepIntervalMs: rag?.spaceTrigger.sweepIntervalMs ?? 300_000,
      stalePendingAfterMs: rag?.spaceTrigger.stalePendingAfterMs ?? 60_000,
      includeErrorVersions:
        rag?.spaceTrigger.includeErrorVersions ?? process.env.RAG_SPACE_REINDEX_INCLUDE_ERRORS === 'true',
      maxSpacesPerSweep: rag?.spaceTrigger.maxSpacesPerSweep ?? 50,
    };
  }

  onApplicationBootstrap(): void {
    const settings = this.getSweepSettings();
    if (!settings.scheduledSweepEnabled || !settings.ragUrlConfigured) {
      return;
    }

    this.sweepTimer = setInterval(() => {
      if (!this.shuttingDown) {
        void this.runScheduledSweep();
      }
    }, settings.sweepIntervalMs);
    this.sweepTimer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    this.shuttingDown = true;
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    if (this.activeSweepPromise) {
      await this.activeSweepPromise.catch(() => undefined);
    }
  }

  /**
   * Manually triggers indexing/reindexing for an entire space (§5.2, #224).
   * Resets eligible versions to `pending`, writes `space.reindex` outbox events with document/version IDs,
   * storage keys, SHA-256 checksums, space language hint, and access snapshots inside one transaction.
   */
  async triggerSpace(
    spaceId: string,
    actor: AuthenticatedUser,
    dto?: TriggerSpaceIndexingDto,
  ): Promise<SpaceIndexingTriggerResultEntity> {
    const scope: SpaceIndexingScope = dto?.scope ?? 'all';
    const force = Boolean(dto?.force);
    const triggerId = randomUUID();
    const requestId = sanitizeRequestId(getRequestId());
    const start = Date.now();

    const summary = await this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<
        Array<{ id: string; schoolId: string; language: string; deletedAt: Date | null }>
      >`
        SELECT id, school_id AS schoolId, language, deleted_at AS deletedAt
        FROM spaces
        WHERE id = ${spaceId}
        FOR UPDATE
      `;
      if (locked.length === 0 || locked[0].deletedAt !== null) {
        throw new NotFoundException(`Space with ID ${spaceId} not found`);
      }

      const space = locked[0];
      assertSchoolAccess(actor, 'documents:manage', space.schoolId);

      const school = await tx.school.findUnique({
        where: { id: space.schoolId },
        select: { status: true },
      });
      if (school?.status?.toLowerCase() === 'deactivated') {
        throw new BadRequestException('Cannot trigger indexing for a space of a deactivated school');
      }

      const languageHint = normalizeLanguageHint(space.language);
      const activeDocs = await tx.document.findMany({
        where: { spaceId, deletedAt: null },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: {
          id: true,
          currentVersion: {
            select: { id: true, versionNo: true, storageKey: true, mimeType: true, checksum: true, status: true },
          },
          versions: {
            orderBy: { versionNo: 'desc' },
            take: 1,
            select: { id: true, versionNo: true, storageKey: true, mimeType: true, checksum: true, status: true },
          },
          access: {
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            select: { targetType: true, targetId: true },
          },
        },
      });

      let skippedNoVersionCount = 0;
      const candidates = activeDocs
        .map((doc) => ({ doc, version: doc.currentVersion ?? doc.versions?.[0] ?? null }))
        .filter(({ version }) => {
          if (!version) {
            skippedNoVersionCount += 1;
            return false;
          }
          if (scope === 'pending_or_error') {
            return version.status === 'pending' || version.status === 'error';
          }
          return true;
        });

      const candidateVersionIds = candidates.map((c) => c.version!.id);
      const activeOutboxVersionIds = new Set<string>();
      if (!force && candidateVersionIds.length > 0) {
        const activeOutboxRows = await tx.documentOutboxEvent.findMany({
          where: {
            versionId: { in: candidateVersionIds },
            action: { in: ['index', 'reindex'] },
            status: { in: ['pending', 'processing'] },
          },
          select: { versionId: true },
        });
        for (const row of activeOutboxRows) {
          if (row.versionId) activeOutboxVersionIds.add(row.versionId);
        }
      }

      const now = new Date();
      const triggeredDocumentIds: string[] = [];
      const triggeredVersionIds: string[] = [];
      let skippedActiveOutboxCount = 0;

      for (const { doc, version } of candidates) {
        const ver = version!;
        if (!force && activeOutboxVersionIds.has(ver.id)) {
          skippedActiveOutboxCount += 1;
          continue;
        }

        // #224: Version moves back to 'pending'; if RAG is down, outbox retains pending event and version stays 'pending'.
        await tx.documentVersion.update({
          where: { id: ver.id },
          data: {
            status: 'pending',
            statusError: null,
            statusChangedAt: now,
          },
        });

        await tx.processingJob.create({
          data: {
            id: randomUUID(),
            versionId: ver.id,
            step: determineInitialProcessingStep(ver.mimeType),
            status: 'pending',
            startedAt: now,
            durationMs: 0,
            ocrConfidence: 1.0,
            pageCount: 0,
            chunkCount: 0,
          },
        });

        await this.outbox.recordLifecycleEvent(tx, {
          eventType: 'space.reindex',
          actionOverride: ver.status === 'pending' || ver.status === 'error' ? 'index' : 'reindex',
          idempotencyKey: `space.reindex:${triggerId}:${ver.id}`,
          schoolId: space.schoolId,
          spaceId,
          documentId: doc.id,
          versionId: ver.id,
          versionNo: ver.versionNo,
          storageKey: ver.storageKey,
          mimeType: ver.mimeType,
          checksum: ver.checksum,
          languageHint,
          accessRules: doc.access.map((rule) => ({
            type: rule.targetType as RagAccessTargetType,
            targetId: rule.targetId,
          })),
          requestId,
        });

        triggeredDocumentIds.push(doc.id);
        triggeredVersionIds.push(ver.id);
      }

      return new SpaceIndexingTriggerResultEntity({
        triggerId,
        spaceId,
        schoolId: space.schoolId,
        languageHint,
        scope,
        totalActiveDocuments: activeDocs.length,
        triggeredCount: triggeredVersionIds.length,
        skippedActiveOutboxCount,
        skippedNoVersionCount,
        triggeredDocumentIds,
        triggeredVersionIds,
      });
    }, { maxWait: 10_000, timeout: 30_000 });

    emitStructuredStageLog(this.logger, {
      stage: 'space_indexing_trigger',
      durationMs: Date.now() - start,
      result: 'ok',
      requestId,
      message: `Triggered indexing for space ${spaceId} (${summary.triggeredCount} queued)`,
      meta: {
        triggerId: summary.triggerId,
        spaceId: summary.spaceId,
        schoolId: summary.schoolId,
        scope: summary.scope,
        triggeredCount: summary.triggeredCount,
        skippedActiveOutboxCount: summary.skippedActiveOutboxCount,
        skippedNoVersionCount: summary.skippedNoVersionCount,
      },
    });

    if (summary.triggeredCount > 0) {
      void this.outboxDispatcher?.notifyPendingEvents();
    }

    return summary;
  }

  /**
   * Scheduled whole-space catch-up sweep (#224): queues stale un-outboxed pending (or optionally error)
   * versions without ever creating duplicate requests for versions already tracked in the outbox.
   */
  async runScheduledSweep(options?: {
    staleBefore?: Date;
    includeErrors?: boolean;
  }): Promise<number> {
    if (this.activeSweepPromise) {
      return this.activeSweepPromise;
    }

    this.activeSweepPromise = this.executeScheduledSweep(options).finally(() => {
      this.activeSweepPromise = null;
    });
    return this.activeSweepPromise;
  }

  private async executeScheduledSweep(options?: {
    staleBefore?: Date;
    includeErrors?: boolean;
  }): Promise<number> {
    const settings = this.getSweepSettings();
    const staleBefore =
      options?.staleBefore ?? new Date(Date.now() - settings.stalePendingAfterMs);
    const includeErrors = options?.includeErrors ?? settings.includeErrorVersions;
    const statuses: ('pending' | 'error')[] = includeErrors ? ['pending', 'error'] : ['pending'];

    const candidateSpaces = await this.prisma.space.findMany({
      where: {
        deletedAt: null,
        school: { status: { not: 'deactivated' } },
        documents: {
          some: {
            deletedAt: null,
            currentVersion: {
              status: { in: statuses },
              statusChangedAt: { lte: staleBefore },
            },
          },
        },
      },
      select: { id: true },
      take: settings.maxSpacesPerSweep,
    });

    if (candidateSpaces.length === 0) {
      return 0;
    }

    let totalTriggered = 0;
    const requestId = sanitizeRequestId(getRequestId());

    for (const { id: spaceId } of candidateSpaces) {
      if (this.shuttingDown) break;

      const triggerId = randomUUID();
      const now = new Date();
      const queuedForSpace = await this.prisma.$transaction(async (tx) => {
        const locked = await tx.$queryRaw<
          Array<{ id: string; schoolId: string; language: string; deletedAt: Date | null }>
        >`
          SELECT id, school_id AS schoolId, language, deleted_at AS deletedAt
          FROM spaces
          WHERE id = ${spaceId}
          FOR UPDATE
        `;
        if (locked.length === 0 || locked[0].deletedAt !== null) {
          return 0;
        }
        const space = locked[0];
        const languageHint = normalizeLanguageHint(space.language);

        const docs = await tx.document.findMany({
          where: {
            spaceId,
            deletedAt: null,
            currentVersion: {
              status: { in: statuses },
              statusChangedAt: { lte: staleBefore },
            },
          },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          select: {
            id: true,
            currentVersion: {
              select: { id: true, versionNo: true, storageKey: true, mimeType: true, checksum: true, status: true },
            },
            access: {
              orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
              select: { targetType: true, targetId: true },
            },
          },
        });

        const versionIds = docs
          .map((d) => d.currentVersion?.id)
          .filter((v): v is string => typeof v === 'string');
        if (versionIds.length === 0) {
          return 0;
        }

        const existingOutbox = await tx.documentOutboxEvent.findMany({
          where: {
            versionId: { in: versionIds },
            action: { in: ['index', 'reindex'] },
            status: { in: ['pending', 'processing', 'processed'] },
          },
          select: { versionId: true, status: true },
        });

        const skipVersionIds = new Set<string>();
        for (const row of existingOutbox) {
          if (!row.versionId) continue;
          // An active 'pending'/'processing' row already guarantees retry; a 'processed' row means RAG already accepted it.
          if (row.status === 'pending' || row.status === 'processing') {
            skipVersionIds.add(row.versionId);
            continue;
          }
          // Skip 'processed' for pending versions so in-flight RAG parsing is never duplicated.
          // Only re-queue when includeErrors is enabled and the version explicitly entered 'error'.
          const matchingDoc = docs.find((d) => d.currentVersion?.id === row.versionId);
          if (matchingDoc?.currentVersion?.status !== 'error') {
            skipVersionIds.add(row.versionId);
          }
        }

        let count = 0;
        for (const doc of docs) {
          const ver = doc.currentVersion;
          if (!ver || skipVersionIds.has(ver.id)) {
            continue;
          }

          await tx.documentVersion.update({
            where: { id: ver.id },
            data: { status: 'pending', statusError: null, statusChangedAt: now },
          });

          await tx.processingJob.create({
            data: {
              id: randomUUID(),
              versionId: ver.id,
              step: determineInitialProcessingStep(ver.mimeType),
              status: 'pending',
              startedAt: now,
              durationMs: 0,
              ocrConfidence: 1.0,
              pageCount: 0,
              chunkCount: 0,
            },
          });

          await this.outbox.recordLifecycleEvent(tx, {
            eventType: 'space.reindex',
            actionOverride: 'index',
            idempotencyKey: `space.reindex:${triggerId}:${ver.id}`,
            schoolId: space.schoolId,
            spaceId,
            documentId: doc.id,
            versionId: ver.id,
            versionNo: ver.versionNo,
            storageKey: ver.storageKey,
            mimeType: ver.mimeType,
            checksum: ver.checksum,
            languageHint,
            accessRules: doc.access.map((rule) => ({
              type: rule.targetType as RagAccessTargetType,
              targetId: rule.targetId,
            })),
            requestId,
          });
          count += 1;
        }
        return count;
      });

      totalTriggered += queuedForSpace;
    }

    if (totalTriggered > 0) {
      emitStructuredStageLog(this.logger, {
        stage: 'space_indexing_sweep',
        durationMs: 0,
        result: 'ok',
        requestId,
        message: `Scheduled sweep queued ${totalTriggered} missed document version(s)`,
        meta: { totalTriggered, spacesScanned: candidateSpaces.length },
      });
      void this.outboxDispatcher?.notifyPendingEvents();
    }

    return totalTriggered;
  }
}
