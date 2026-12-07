import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { DocumentOutboxEvent } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import type { RagConfig } from '../../config/index.js';
import {
  emitStructuredStageLog,
  redactSensitiveText,
  runWithRequestContext,
  sanitizeRequestId,
} from '../../common/observability/index.js';
import { DocumentOutboxService } from './document-outbox.service.js';

const NON_RETRYABLE_HTTP_STATUSES = new Set([400, 422]);

export interface OutboxDispatchSummary {
  claimed: number;
  processed: number;
  retried: number;
  deadLettered: number;
  deferredForOrder: number;
}

export function computeRetryDelayMs(
  attemptNumber: number,
  baseBackoffMs: number,
  maxBackoffMs: number,
  retryAfterHeader?: string | null,
): number {
  if (retryAfterHeader) {
    const seconds = Number(retryAfterHeader.trim());
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(maxBackoffMs, Math.round(seconds * 1000));
    }
    const parsedDateMs = Date.parse(retryAfterHeader);
    if (Number.isFinite(parsedDateMs)) {
      const deltaMs = parsedDateMs - Date.now();
      if (deltaMs > 0) {
        return Math.min(maxBackoffMs, deltaMs);
      }
    }
  }

  const exponent = Math.max(0, attemptNumber - 1);
  return Math.min(maxBackoffMs, Math.round(baseBackoffMs * 2 ** exponent));
}

@Injectable()
export class DocumentOutboxDispatcher implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(DocumentOutboxDispatcher.name);
  private readonly workerId = `outbox-${process.pid}-${randomUUID().slice(0, 8)}`;

  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private activeDrainPromise: Promise<OutboxDispatchSummary> | null = null;
  private rerunRequested = false;
  private shuttingDown = false;
  private shutdownAbortController = new AbortController();

  constructor(
    private readonly outboxService: DocumentOutboxService,
    @Optional() private readonly configService?: ConfigService,
  ) {}

  private getConfig(): RagConfig {
    const configured = this.configService?.get<RagConfig>('rag');
    if (configured) {
      return configured;
    }

    const url = process.env.RAG_URL?.trim()?.replace(/\/+$/, '') || null;
    const serviceToken = process.env.RAG_SERVICE_TOKEN?.trim() || null;
    const contractVersion = process.env.RAG_CONTRACT_VERSION?.trim() || '1.0';
    const enabledEnv = process.env.RAG_OUTBOX_ENABLED?.trim().toLowerCase();
    const enabled = enabledEnv === 'false' ? false : enabledEnv === 'true' ? true : Boolean(url);

    return {
      url,
      serviceToken,
      contractVersion,
      outbox: {
        enabled,
        batchSize: parseIntOr(process.env.RAG_OUTBOX_BATCH_SIZE, 20),
        pollIntervalMs: parseIntOr(process.env.RAG_OUTBOX_POLL_INTERVAL_MS, 5000),
        leaseTimeoutMs: parseIntOr(process.env.RAG_OUTBOX_LEASE_TIMEOUT_MS, 60_000),
        requestTimeoutMs: parseIntOr(process.env.RAG_OUTBOX_REQUEST_TIMEOUT_MS, 5000),
        maxAttempts: parseIntOr(process.env.RAG_OUTBOX_MAX_ATTEMPTS, 10),
        baseBackoffMs: parseIntOr(process.env.RAG_OUTBOX_BASE_BACKOFF_MS, 1000),
        maxBackoffMs: parseIntOr(process.env.RAG_OUTBOX_MAX_BACKOFF_MS, 300_000),
      },
    };
  }

  onApplicationBootstrap(): void {
    const config = this.getConfig();
    if (!config.outbox.enabled || !config.url) {
      return;
    }

    if (!config.serviceToken) {
      this.logger.warn('RAG_URL is set without RAG_SERVICE_TOKEN; outbox dispatch is paused until configured.');
      return;
    }

    // Kick an immediate startup sweep so unprocessed/stale events from before a crash are delivered promptly.
    void this.notifyPendingEvents();

    this.pollTimer = setInterval(() => {
      if (!this.shuttingDown) {
        void this.notifyPendingEvents();
      }
    }, config.outbox.pollIntervalMs);
    this.pollTimer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    this.shuttingDown = true;
    this.rerunRequested = false;

    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }

    this.shutdownAbortController.abort();

    if (this.activeDrainPromise) {
      await this.activeDrainPromise.catch(() => undefined);
    }
  }

  /**
   * Triggers a background drain after a DB commit. Coalesces concurrent signals so only one
   * loop runs at a time per worker instance.
   */
  notifyPendingEvents(): Promise<OutboxDispatchSummary> {
    const config = this.getConfig();
    if (this.shuttingDown || !config.outbox.enabled || !config.url || !config.serviceToken) {
      return Promise.resolve({
        claimed: 0,
        processed: 0,
        retried: 0,
        deadLettered: 0,
        deferredForOrder: 0,
      });
    }
    return this.drainPending();
  }

  /**
   * Drains all due outbox events (pending + expired processing leases) in chronological order.
   * Preserves per-document FIFO causality when an earlier event for a document fails transiently.
   */
  async drainPending(): Promise<OutboxDispatchSummary> {
    if (this.activeDrainPromise) {
      this.rerunRequested = true;
      return this.activeDrainPromise;
    }

    this.activeDrainPromise = this.runDrainLoop().finally(() => {
      this.activeDrainPromise = null;
    });
    return this.activeDrainPromise;
  }

  private async runDrainLoop(): Promise<OutboxDispatchSummary> {
    const summary: OutboxDispatchSummary = {
      claimed: 0,
      processed: 0,
      retried: 0,
      deadLettered: 0,
      deferredForOrder: 0,
    };

    const config = this.getConfig();
    if (!config.url || !config.serviceToken) {
      return summary;
    }

    while (!this.shuttingDown) {
      this.rerunRequested = false;

      const batch = await this.outboxService.claimPendingBatch(
        config.outbox.batchSize,
        config.outbox.leaseTimeoutMs,
        this.workerId,
      );

      if (batch.length === 0) {
        if (!this.rerunRequested) {
          break;
        }
        continue;
      }

      summary.claimed += batch.length;
      const deferredUntilByDocument = new Map<string, Date>();
      let batchProgressed = 0;

      for (const event of batch) {
        if (this.shuttingDown) {
          await this.outboxService.releaseClaim(event.id, this.workerId, new Date()).catch(() => undefined);
          summary.deferredForOrder += 1;
          continue;
        }

        const docKey = event.documentId ?? `space:${event.spaceId}`;
        const blockedUntil = deferredUntilByDocument.get(docKey);
        if (blockedUntil) {
          await this.outboxService.releaseClaim(event.id, this.workerId, blockedUntil);
          summary.deferredForOrder += 1;
          continue;
        }

        const outcome = await this.dispatchSingleEvent(event, config);
        if (outcome.status === 'processed') {
          summary.processed += 1;
          batchProgressed += 1;
        } else if (outcome.status === 'dead_letter') {
          summary.deadLettered += 1;
          batchProgressed += 1;
        } else {
          summary.retried += 1;
          if (outcome.nextAttemptAt) {
            deferredUntilByDocument.set(docKey, outcome.nextAttemptAt);
          }
        }
      }

      // If no item in the batch finished or dead-lettered, stop now rather than spinning on retrying items.
      if (batchProgressed === 0 && !this.rerunRequested) {
        break;
      }
    }

    return summary;
  }

  private async dispatchSingleEvent(
    event: DocumentOutboxEvent,
    config: RagConfig,
  ): Promise<{ status: 'processed' | 'pending' | 'dead_letter'; nextAttemptAt: Date | null }> {
    const correlationId = sanitizeRequestId(event.requestId);
    const start = Date.now();
    const endpoint = `${config.url}/internal/v1/ingest`;

    return runWithRequestContext(correlationId, async () => {
      const timeoutController = new AbortController();
      const timeoutHandle = setTimeout(() => timeoutController.abort(), config.outbox.requestTimeoutMs);
      timeoutHandle.unref?.();

      const onShutdownAbort = () => timeoutController.abort();
      this.shutdownAbortController.signal.addEventListener('abort', onShutdownAbort, { once: true });

      try {
        const response = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${config.serviceToken}`,
            'X-Orvia-Contract-Version': config.contractVersion,
            'X-Request-Id': correlationId,
            'Idempotency-Key': event.idempotencyKey,
            'X-Orvia-Outbox-Event-Id': event.id,
            'X-Orvia-Event-Type': event.eventType,
          },
          body: JSON.stringify(event.payload),
          signal: timeoutController.signal,
        });

        const responseJson = await response.json().catch(() => null) as Record<string, unknown> | null;

        if (response.ok) {
          await this.outboxService.markProcessed(event.id, this.workerId);
          emitStructuredStageLog(this.logger, {
            stage: 'outbox_dispatch',
            durationMs: Date.now() - start,
            result: 'ok',
            requestId: correlationId,
            message: `Dispatched ${event.eventType} (${event.action}) to RAG ingest`,
            meta: {
              outboxEventId: event.id,
              eventType: event.eventType,
              action: event.action,
              documentId: event.documentId,
              versionId: event.versionId,
              idempotencyKey: event.idempotencyKey,
              statusCode: response.status,
              deduplicated: Boolean(responseJson?.deduplicated),
              attempts: event.attempts + 1,
            },
          });
          return { status: 'processed', nextAttemptAt: null };
        }

        const terminal = NON_RETRYABLE_HTTP_STATUSES.has(response.status);
        const detail =
          typeof responseJson?.detail === 'string'
            ? responseJson.detail
            : typeof responseJson?.message === 'string'
              ? responseJson.message
              : response.statusText || 'HTTP error';
        const reason = redactSensitiveText(`RAG ingest HTTP ${response.status}: ${detail}`);
        const retryDelayMs = computeRetryDelayMs(
          event.attempts + 1,
          config.outbox.baseBackoffMs,
          config.outbox.maxBackoffMs,
          response.headers.get('retry-after'),
        );

        const updated = await this.outboxService.markRetryOrDeadLetter(event, this.workerId, reason, {
          retryDelayMs,
          terminal,
        });

        emitStructuredStageLog(this.logger, {
          stage: 'outbox_dispatch',
          durationMs: Date.now() - start,
          result: updated.status === 'dead_letter' ? 'error' : 'failed',
          level: updated.status === 'dead_letter' ? 'error' : 'warn',
          requestId: correlationId,
          message: `RAG ingest returned ${response.status} for ${event.eventType}`,
          meta: {
            outboxEventId: event.id,
            eventType: event.eventType,
            action: event.action,
            documentId: event.documentId,
            statusCode: response.status,
            attempts: updated.attempts,
            terminal: updated.status === 'dead_letter',
            error: reason,
          },
        });

        return updated;
      } catch (err) {
        if (this.shuttingDown) {
          await this.outboxService.releaseClaim(event.id, this.workerId, new Date()).catch(() => undefined);
          return { status: 'pending', nextAttemptAt: new Date() };
        }

        const rawReason = err instanceof Error ? err.message : String(err);
        const reason = redactSensitiveText(`RAG ingest request error: ${rawReason}`);
        const retryDelayMs = computeRetryDelayMs(
          event.attempts + 1,
          config.outbox.baseBackoffMs,
          config.outbox.maxBackoffMs,
        );

        const updated = await this.outboxService.markRetryOrDeadLetter(event, this.workerId, reason, {
          retryDelayMs,
        });

        emitStructuredStageLog(this.logger, {
          stage: 'outbox_dispatch',
          durationMs: Date.now() - start,
          result: updated.status === 'dead_letter' ? 'error' : 'failed',
          level: updated.status === 'dead_letter' ? 'error' : 'warn',
          requestId: correlationId,
          message: `Failed dispatching ${event.eventType} to RAG ingest`,
          meta: {
            outboxEventId: event.id,
            eventType: event.eventType,
            action: event.action,
            documentId: event.documentId,
            attempts: updated.attempts,
            terminal: updated.status === 'dead_letter',
            error: reason,
          },
        });

        return updated;
      } finally {
        clearTimeout(timeoutHandle);
        this.shutdownAbortController.signal.removeEventListener('abort', onShutdownAbort);
      }
    });
  }
}

function parseIntOr(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}
