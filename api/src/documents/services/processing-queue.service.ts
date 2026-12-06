import { Injectable, Logger } from '@nestjs/common';
import {
  emitStructuredStageLog,
  getRequestId,
  redactSensitiveText,
  runWithRequestContext,
  sanitizeRequestId,
} from '../../common/observability/index.js';
import { PrismaService } from '../../database/prisma.service.js';
import { ACTIVE_DOCUMENT } from '../utils/active-space.util.js';
import {
  type ProcessingPipelineStep,
  determineInitialProcessingStep,
} from '../utils/magic-bytes.util.js';

export interface EnqueueProcessingJobInput {
  jobId: string;
  versionId: string;
  documentId: string;
  spaceId: string;
  storageKey: string;
  mimeType: string;
  targetStep?: ProcessingPipelineStep;
  requestId?: string;
}

@Injectable()
export class ProcessingQueueService {
  private readonly logger = new Logger(ProcessingQueueService.name);
  private readonly pendingJobs: EnqueueProcessingJobInput[] = [];

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Pushes a processing job to the asynchronous ingestion queue (§6 Scalabilité, §9 Processing, #150)
   * while propagating the caller's correlation `requestId` into background execution (#220).
   */
  enqueueJob(job: EnqueueProcessingJobInput): void {
    const correlationId = sanitizeRequestId(job.requestId ?? getRequestId());
    const trackedJob: EnqueueProcessingJobInput = { ...job, requestId: correlationId };
    this.pendingJobs.push(trackedJob);

    emitStructuredStageLog(this.logger, {
      stage: 'ingestion_enqueue',
      durationMs: 0,
      result: 'ok',
      requestId: correlationId,
      message: `Enqueued processing job ${job.jobId} for document ${job.documentId} (version: ${job.versionId})`,
      meta: {
        jobId: job.jobId,
        documentId: job.documentId,
        versionId: job.versionId,
        spaceId: job.spaceId,
      },
    });

    // Propagate requestId cleanly across the async boundary into background job dispatch.
    setImmediate(() => {
      void runWithRequestContext(correlationId, () =>
        this.processNext(trackedJob, correlationId).catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          emitStructuredStageLog(this.logger, {
            stage: 'ingestion_queue_dispatch',
            durationMs: 0,
            result: 'error',
            requestId: correlationId,
            level: 'error',
            message: `Background processing error for job ${job.jobId}: ${redactSensitiveText(msg)}`,
            meta: {
              jobId: job.jobId,
              versionId: job.versionId,
            },
          });
        }),
      );
    });
  }

  /**
   * Number of pending jobs in memory queue.
   */
  getPendingJobCount(): number {
    return this.pendingJobs.length;
  }

  /**
   * Background processor hook: transitions job to format-specific queued state or invokes pipeline worker (§9, #150).
   */
  private async processNext(job: EnqueueProcessingJobInput, correlationId: string): Promise<void> {
    const startedAt = performance.now();
    try {
      // A space (#98) or document deleted while the job waited must not be ingested: skip the job.
      const active = await this.prisma.document.findFirst({
        where: { id: job.documentId, ...ACTIVE_DOCUMENT },
        select: { id: true },
      });
      if (!active) {
        emitStructuredStageLog(this.logger, {
          stage: 'ingestion_queue_dispatch',
          durationMs: performance.now() - startedAt,
          result: 'skipped',
          requestId: correlationId,
          level: 'warn',
          message: `Skipped processing job ${job.jobId}: document ${job.documentId} or its space was deleted`,
          meta: {
            jobId: job.jobId,
            documentId: job.documentId,
            versionId: job.versionId,
          },
        });
        return;
      }

      const resolvedStep = job.targetStep ?? determineInitialProcessingStep(job.mimeType);
      const nextStep = `${resolvedStep}_queued`;
      // Transition processing job state to mark step received
      await this.prisma.processingJob.update({
        where: { id: job.jobId },
        data: {
          step: nextStep,
          updatedAt: new Date(),
        },
      });

      emitStructuredStageLog(this.logger, {
        stage: 'ingestion_queue_dispatch',
        durationMs: performance.now() - startedAt,
        result: 'ok',
        requestId: correlationId,
        message: `Background worker dispatched ${nextStep} for job ${job.jobId}`,
        meta: {
          jobId: job.jobId,
          documentId: job.documentId,
          versionId: job.versionId,
          step: nextStep,
        },
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      emitStructuredStageLog(this.logger, {
        stage: 'ingestion_queue_dispatch',
        durationMs: performance.now() - startedAt,
        result: 'error',
        requestId: correlationId,
        level: 'warn',
        message: `Could not update processing job ${job.jobId}: ${redactSensitiveText(msg)}`,
        meta: {
          jobId: job.jobId,
          versionId: job.versionId,
        },
      });
    } finally {
      const idx = this.pendingJobs.findIndex((j) => j.jobId === job.jobId);
      if (idx !== -1) {
        this.pendingJobs.splice(idx, 1);
      }
    }
  }
}

