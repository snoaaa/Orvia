import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConfigService } from '@nestjs/config';
import type { DocumentOutboxEvent, Prisma } from '@prisma/client';
import { runWithRequestContext } from '../../common/observability/index.js';
import type { PrismaService } from '../../database/prisma.service.js';
import type { RagConfig } from '../../config/index.js';
import {
  DocumentOutboxDispatcher,
  DocumentOutboxService,
  buildOutboxRecordCreateInput,
  computeRetryDelayMs,
} from './index.js';

const UUID_1 = '11111111-1111-4111-8111-111111111111';
const UUID_2 = '22222222-2222-4222-8222-222222222222';
const UUID_3 = '33333333-3333-4333-8333-333333333333';
const UUID_4 = '44444444-4444-4444-8444-444444444444';

function makeEventRow(overrides: Partial<DocumentOutboxEvent> = {}): DocumentOutboxEvent {
  const created = buildOutboxRecordCreateInput({
    eventType: 'version.uploaded',
    schoolId: UUID_1,
    spaceId: UUID_2,
    documentId: UUID_3,
    versionId: UUID_4,
    versionNo: 1,
    storageKey: `spaces/${UUID_2}/documents/${UUID_3}/v1.pdf`,
    mimeType: 'application/pdf',
    checksum: 'a'.repeat(64),
    requestId: 'trace-unit-223',
    accessRules: [],
  });
  return {
    id: created.id!,
    eventType: created.eventType,
    action: created.action,
    idempotencyKey: created.idempotencyKey,
    requestId: created.requestId ?? null,
    schoolId: created.schoolId,
    spaceId: created.spaceId,
    documentId: created.documentId ?? null,
    versionId: created.versionId ?? null,
    versionNo: created.versionNo ?? null,
    payload: created.payload as Prisma.JsonValue,
    status: 'processing',
    attempts: 0,
    maxAttempts: 3,
    nextAttemptAt: new Date(),
    lockedAt: new Date(),
    lockedBy: 'worker-1',
    processedAt: null,
    lastError: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

describe('DocumentOutboxService & DocumentOutboxDispatcher (#223)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('buildOutboxRecordCreateInput', () => {
    it.each([
      ['version.uploaded', 'index'],
      ['version.replaced', 'reindex'],
      ['document.deleted', 'delete'],
      ['document.unpublished', 'delete'],
      ['document.access_changed', 'update_access'],
      ['space.deleted', 'delete'],
    ] as const)('maps %s to RAG ingest action %s with strict RagIngestRequest payload keys', (eventType, expectedAction) => {
      const record = runWithRequestContext('req-trace-abc-123', () =>
        buildOutboxRecordCreateInput({
          eventType,
          schoolId: UUID_1.toUpperCase(),
          spaceId: UUID_2,
          documentId: UUID_3,
          versionId: UUID_4,
          versionNo: 2,
          storageKey: '\\spaces\\doc\\v2.pdf',
          mimeType: 'Application/PDF',
          checksum: 'B'.repeat(64),
          accessRules: [{ type: 'role', targetId: UUID_4.toUpperCase() }],
        }),
      );

      expect(record.action).toBe(expectedAction);
      expect(record.idempotencyKey.length).toBeGreaterThan(0);
      expect(record.idempotencyKey.length).toBeLessThanOrEqual(128);
      expect(record.requestId).toBe('req-trace-abc-123');

      const payload = record.payload as Record<string, unknown>;
      expect(Object.keys(payload).sort()).toEqual([
        'accessRules',
        'action',
        'checksum',
        'contractVersion',
        'documentId',
        'idempotencyKey',
        'languageHint',
        'mimeType',
        'requestId',
        'schoolId',
        'spaceId',
        'storageKey',
        'versionId',
        'versionNo',
      ]);
      expect(payload).toMatchObject({
        contractVersion: '1.0',
        requestId: 'req-trace-abc-123',
        action: expectedAction,
        schoolId: UUID_1,
        spaceId: UUID_2,
        documentId: UUID_3,
        versionId: UUID_4,
        versionNo: 2,
        storageKey: 'spaces/doc/v2.pdf',
        mimeType: 'application/pdf',
        checksum: 'b'.repeat(64),
        languageHint: null,
        accessRules: [{ type: 'role', targetId: UUID_4 }],
      });
    });

    it('normalizes supported space language hints (fr/en) onto the ingest payload (#224)', () => {
      const fr = buildOutboxRecordCreateInput({
        eventType: 'version.uploaded',
        schoolId: UUID_1,
        spaceId: UUID_2,
        documentId: UUID_3,
        versionId: UUID_4,
        languageHint: ' FR ',
      });
      const unknown = buildOutboxRecordCreateInput({
        eventType: 'space.reindex',
        actionOverride: 'index',
        schoolId: UUID_1,
        spaceId: UUID_2,
        documentId: UUID_3,
        versionId: UUID_4,
        languageHint: 'es',
      });
      expect((fr.payload as Record<string, unknown>).languageHint).toBe('fr');
      expect((unknown.payload as Record<string, unknown>).languageHint).toBeNull();
      expect(unknown.action).toBe('index');
    });

    it('normalizes legacy short checksums to deterministic 64-hex SHA-256 digests', () => {
      const first = buildOutboxRecordCreateInput({
        eventType: 'document.deleted',
        schoolId: UUID_1,
        spaceId: UUID_2,
        documentId: UUID_3,
        checksum: 'sha-legacy-fixture',
      });
      const second = buildOutboxRecordCreateInput({
        eventType: 'document.deleted',
        schoolId: UUID_1,
        spaceId: UUID_2,
        documentId: UUID_3,
        checksum: 'sha-legacy-fixture',
      });

      const p1 = first.payload as Record<string, unknown>;
      const p2 = second.payload as Record<string, unknown>;
      expect(p1.checksum).toMatch(/^[a-f0-9]{64}$/);
      expect(p1.checksum).toBe(p2.checksum);
    });
  });

  describe('DocumentOutboxService', () => {
    let mockPrisma: any;
    let service: DocumentOutboxService;

    beforeEach(() => {
      mockPrisma = {
        documentOutboxEvent: {
          create: vi.fn().mockImplementation(async ({ data }: any) => ({
            ...data,
            createdAt: new Date(),
            updatedAt: new Date(),
          })),
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
          findMany: vi.fn().mockResolvedValue([]),
        },
        document: {
          findUnique: vi.fn(),
          findMany: vi.fn(),
        },
        $queryRaw: vi.fn().mockResolvedValue([]),
        $transaction: vi.fn().mockImplementation(async (cb: (tx: any) => Promise<unknown>) => cb(mockPrisma)),
      };
      service = new DocumentOutboxService(mockPrisma as unknown as PrismaService);
    });

    it('writes events strictly inside the provided transaction client', async () => {
      const txClient = {
        documentOutboxEvent: {
          create: vi.fn().mockImplementation(async ({ data }: any) => ({ ...data })),
        },
      } as unknown as Prisma.TransactionClient;

      await service.recordLifecycleEvent(txClient, {
        eventType: 'version.uploaded',
        schoolId: UUID_1,
        spaceId: UUID_2,
        documentId: UUID_3,
        versionId: UUID_4,
        versionNo: 1,
        storageKey: 'spaces/s/doc/v1.pdf',
        mimeType: 'application/pdf',
        checksum: 'c'.repeat(64),
      });

      expect((txClient as any).documentOutboxEvent.create).toHaveBeenCalledTimes(1);
      expect(mockPrisma.documentOutboxEvent.create).not.toHaveBeenCalled();
    });

    it('emits space.deleted events for every active document in a deleted space', async () => {
      mockPrisma.document.findMany.mockResolvedValueOnce([
        {
          id: UUID_3,
          currentVersion: {
            id: UUID_4,
            versionNo: 3,
            storageKey: 'spaces/s/d1/v3.pdf',
            mimeType: 'application/pdf',
            checksum: 'd'.repeat(64),
          },
          versions: [],
        },
        {
          id: UUID_4,
          currentVersion: null,
          versions: [],
        },
      ]);

      const events = await service.recordSpaceDeletedEvents(mockPrisma, {
        spaceId: UUID_2,
        schoolId: UUID_1,
        requestId: 'trace-space-del',
      });

      expect(events).toHaveLength(2);
      expect(mockPrisma.documentOutboxEvent.create).toHaveBeenCalledTimes(2);
      expect(events[0]).toMatchObject({
        eventType: 'space.deleted',
        action: 'delete',
        documentId: UUID_3,
        versionId: UUID_4,
        versionNo: 3,
      });
      expect(events[1]).toMatchObject({
        eventType: 'space.deleted',
        action: 'delete',
        documentId: UUID_4,
        versionId: null,
      });
    });

    it('emits a space-level event when deleting an empty space', async () => {
      mockPrisma.document.findMany.mockResolvedValueOnce([]);
      const events = await service.recordSpaceDeletedEvents(mockPrisma, {
        spaceId: UUID_2,
        schoolId: UUID_1,
      });

      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        eventType: 'space.deleted',
        action: 'delete',
        spaceId: UUID_2,
        documentId: null,
      });
    });

    it('redacts credentials when persisting failed dispatch errors and dead-letters at maxAttempts', async () => {
      const event = makeEventRow({ attempts: 2, maxAttempts: 3 });

      const result = await service.markRetryOrDeadLetter(
        event,
        'worker-1',
        'Bearer super-secret-token failed at https://user:pw@rag.internal',
        { retryDelayMs: 5000 },
      );

      expect(result.status).toBe('dead_letter');
      expect(result.attempts).toBe(3);
      const updateArg = mockPrisma.documentOutboxEvent.updateMany.mock.calls[0][0];
      expect(updateArg.data.status).toBe('dead_letter');
      expect(updateArg.data.lastError).not.toContain('super-secret-token');
      expect(updateArg.data.lastError).not.toContain(':pw@');
      expect(updateArg.data.lastError).toContain('Bearer ***');
    });
  });

  describe('DocumentOutboxDispatcher', () => {
    let outboxService: {
      claimPendingBatch: ReturnType<typeof vi.fn>;
      markProcessed: ReturnType<typeof vi.fn>;
      releaseClaim: ReturnType<typeof vi.fn>;
      markRetryOrDeadLetter: ReturnType<typeof vi.fn>;
    };
    let configService: ConfigService;
    let ragConfigValue: RagConfig;

    beforeEach(() => {
      ragConfigValue = {
        url: 'http://127.0.0.1:18080',
        serviceToken: 'service-secret-token-223',
        contractVersion: '1.0',
        outbox: {
          enabled: true,
          batchSize: 20,
          pollIntervalMs: 60_000,
          leaseTimeoutMs: 60_000,
          requestTimeoutMs: 2000,
          maxAttempts: 5,
          baseBackoffMs: 1000,
          maxBackoffMs: 30_000,
        },
        spaceTrigger: {
          scheduledSweepEnabled: false,
          sweepIntervalMs: 300_000,
          stalePendingAfterMs: 60_000,
          includeErrorVersions: false,
          maxSpacesPerSweep: 50,
        },
      };
      configService = { get: vi.fn().mockReturnValue(ragConfigValue) } as unknown as ConfigService;
      outboxService = {
        claimPendingBatch: vi.fn().mockResolvedValue([]),
        markProcessed: vi.fn().mockResolvedValue(true),
        releaseClaim: vi.fn().mockResolvedValue(true),
        markRetryOrDeadLetter: vi.fn().mockResolvedValue({
          status: 'pending',
          attempts: 1,
          nextAttemptAt: new Date(Date.now() + 2000),
        }),
      };
    });

    it('dispatches pending event with auth, contract version, idempotency, and X-Request-Id headers', async () => {
      const event = makeEventRow({ requestId: 'trace-e2e-xyz', eventType: 'version.replaced', action: 'reindex' });
      outboxService.claimPendingBatch.mockResolvedValueOnce([event]);

      const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(JSON.stringify({ accepted: true, deduplicated: false }), {
          status: 202,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      const dispatcher = new DocumentOutboxDispatcher(
        outboxService as unknown as DocumentOutboxService,
        configService,
      );

      const summary = await dispatcher.drainPending();

      expect(summary).toEqual({
        claimed: 1,
        processed: 1,
        retried: 0,
        deadLettered: 0,
        deferredForOrder: 0,
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('http://127.0.0.1:18080/internal/v1/ingest');
      expect(init?.method).toBe('POST');
      expect(init?.headers).toMatchObject({
        'Content-Type': 'application/json',
        Authorization: 'Bearer service-secret-token-223',
        'X-Orvia-Contract-Version': '1.0',
        'X-Request-Id': 'trace-e2e-xyz',
        'Idempotency-Key': event.idempotencyKey,
        'X-Orvia-Outbox-Event-Id': event.id,
        'X-Orvia-Event-Type': 'version.replaced',
      });
      expect(outboxService.markProcessed).toHaveBeenCalledTimes(1);
      await dispatcher.onModuleDestroy();
    });

    it('preserves FIFO order per document when an earlier event fails with 503 while still delivering other docs', async () => {
      const doc1Upload = makeEventRow({ id: 'evt-1', documentId: UUID_3, eventType: 'version.uploaded', action: 'index' });
      const doc1Delete = makeEventRow({ id: 'evt-2', documentId: UUID_3, eventType: 'document.deleted', action: 'delete' });
      const doc2Upload = makeEventRow({ id: 'evt-3', documentId: UUID_4, eventType: 'version.uploaded', action: 'index' });
      outboxService.claimPendingBatch.mockResolvedValueOnce([doc1Upload, doc1Delete, doc2Upload]);

      const fetchMock = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ detail: 'RAG overloaded' }), {
            status: 503,
            headers: { 'Retry-After': '4' },
          }),
        )
        .mockResolvedValueOnce(new Response(JSON.stringify({ deduplicated: false }), { status: 202 }));

      const dispatcher = new DocumentOutboxDispatcher(
        outboxService as unknown as DocumentOutboxService,
        configService,
      );

      const summary = await dispatcher.drainPending();

      expect(summary).toEqual({
        claimed: 3,
        processed: 1,
        retried: 1,
        deadLettered: 0,
        deferredForOrder: 1,
      });
      // doc1Delete MUST NOT be delivered before doc1Upload succeeds
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(outboxService.markRetryOrDeadLetter).toHaveBeenCalledWith(
        doc1Upload,
        expect.any(String),
        expect.stringContaining('HTTP 503'),
        expect.objectContaining({ retryDelayMs: 4000, terminal: false }),
      );
      expect(outboxService.releaseClaim).toHaveBeenCalledWith('evt-2', expect.any(String), expect.any(Date));
      expect(outboxService.markProcessed).toHaveBeenCalledWith('evt-3', expect.any(String));
      await dispatcher.onModuleDestroy();
    });

    it('marks permanent 422 payload errors as terminal dead_letter without retrying', async () => {
      const badEvent = makeEventRow({ id: 'evt-bad' });
      outboxService.claimPendingBatch.mockResolvedValueOnce([badEvent]);
      outboxService.markRetryOrDeadLetter.mockResolvedValueOnce({
        status: 'dead_letter',
        attempts: 1,
        nextAttemptAt: null,
      });

      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(JSON.stringify({ detail: 'validation error' }), { status: 422 }),
      );

      const dispatcher = new DocumentOutboxDispatcher(
        outboxService as unknown as DocumentOutboxService,
        configService,
      );

      const summary = await dispatcher.drainPending();
      expect(summary.deadLettered).toBe(1);
      expect(outboxService.markRetryOrDeadLetter).toHaveBeenCalledWith(
        badEvent,
        expect.any(String),
        expect.stringContaining('422'),
        expect.objectContaining({ terminal: true }),
      );
      await dispatcher.onModuleDestroy();
    });

    it('computes exponential backoff capped at maxBackoffMs', () => {
      expect(computeRetryDelayMs(1, 1000, 10_000)).toBe(1000);
      expect(computeRetryDelayMs(2, 1000, 10_000)).toBe(2000);
      expect(computeRetryDelayMs(3, 1000, 10_000)).toBe(4000);
      expect(computeRetryDelayMs(5, 1000, 10_000)).toBe(10_000);
      expect(computeRetryDelayMs(1, 1000, 10_000, '3')).toBe(3000);
    });

    it('triggers recovery dispatch immediately on restart bootstrap', async () => {
      const event = makeEventRow({ id: 'evt-restart' });
      outboxService.claimPendingBatch.mockResolvedValueOnce([event]);

      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(JSON.stringify({ status: 'pending' }), { status: 202 }),
      );

      const dispatcher = new DocumentOutboxDispatcher(
        outboxService as unknown as DocumentOutboxService,
        configService,
      );

      dispatcher.onApplicationBootstrap();
      await vi.waitFor(() => {
        expect(outboxService.markProcessed).toHaveBeenCalledWith('evt-restart', expect.any(String));
      });
      await dispatcher.onModuleDestroy();
    });
  });
});
