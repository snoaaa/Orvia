import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthenticatedUser } from '../../auth/types/authenticated-user.js';
import type { PrismaService } from '../../database/prisma.service.js';
import type { DocumentOutboxDispatcher } from './document-outbox.dispatcher.js';
import type { DocumentOutboxService } from './document-outbox.service.js';
import { SpaceIndexingTriggerService } from './space-indexing-trigger.service.js';

const manager = (schoolId = 'school-1', permissions = ['documents:manage']): AuthenticatedUser =>
  ({
    id: 'mgr-1',
    email: 'mgr@school.edu',
    fullName: 'Manager',
    status: 'ACTIVE',
    assignments: [{ role: 'CONTENT_MANAGER', scope: 'school', schoolId, groupId: null, permissions }],
    permissions,
    schoolIds: [schoolId],
    isPlatformAdmin: false,
    role: 'CONTENT_MANAGER',
    schoolId,
    sessionId: 'sess-1',
  }) as AuthenticatedUser;

describe('SpaceIndexingTriggerService (#224)', () => {
  let prisma: any;
  let outbox: { recordLifecycleEvent: ReturnType<typeof vi.fn> };
  let dispatcher: { notifyPendingEvents: ReturnType<typeof vi.fn> };
  let service: SpaceIndexingTriggerService;

  beforeEach(() => {
    prisma = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: 'space-1', schoolId: 'school-1', language: 'fr', deletedAt: null }]),
      school: { findUnique: vi.fn().mockResolvedValue({ status: 'active' }) },
      space: { findMany: vi.fn().mockResolvedValue([]) },
      document: { findMany: vi.fn().mockResolvedValue([]) },
      documentOutboxEvent: { findMany: vi.fn().mockResolvedValue([]) },
      documentVersion: { update: vi.fn().mockResolvedValue({}) },
      processingJob: { create: vi.fn().mockResolvedValue({}) },
      $transaction: vi.fn().mockImplementation(async (cb: (tx: any) => Promise<unknown>) => cb(prisma)),
    };
    outbox = {
      recordLifecycleEvent: vi.fn().mockResolvedValue({ id: 'evt-1' }),
    };
    dispatcher = {
      notifyPendingEvents: vi.fn().mockResolvedValue({
        claimed: 0,
        processed: 0,
        retried: 0,
        deadLettered: 0,
        deferredForOrder: 0,
      }),
    };
    service = new SpaceIndexingTriggerService(
      prisma as unknown as PrismaService,
      outbox as unknown as DocumentOutboxService,
      dispatcher as unknown as DocumentOutboxDispatcher,
    );
  });

  it('queues eligible active documents, resets version statuses to pending, forwards languageHint & access snapshot, and skips drafts/active outbox items', async () => {
    prisma.document.findMany.mockResolvedValueOnce([
      {
        id: 'doc-avail',
        currentVersion: {
          id: 'ver-avail',
          versionNo: 2,
          storageKey: 'spaces/space-1/docs/doc-avail/v2.pdf',
          mimeType: 'application/pdf',
          checksum: 'a'.repeat(64),
          status: 'available',
        },
        versions: [],
        access: [{ targetType: 'school', targetId: 'school-1' }],
      },
      {
        id: 'doc-inflight',
        currentVersion: {
          id: 'ver-inflight',
          versionNo: 1,
          storageKey: 'spaces/space-1/docs/doc-inflight/v1.pdf',
          mimeType: 'application/pdf',
          checksum: 'b'.repeat(64),
          status: 'pending',
        },
        versions: [],
        access: [],
      },
      {
        id: 'doc-draft',
        currentVersion: null,
        versions: [],
        access: [],
      },
    ]);
    prisma.documentOutboxEvent.findMany.mockResolvedValueOnce([{ versionId: 'ver-inflight' }]);

    const result = await service.triggerSpace('space-1', manager(), { scope: 'all' });

    expect(result).toMatchObject({
      spaceId: 'space-1',
      schoolId: 'school-1',
      languageHint: 'fr',
      scope: 'all',
      totalActiveDocuments: 3,
      triggeredCount: 1,
      skippedActiveOutboxCount: 1,
      skippedNoVersionCount: 1,
      triggeredDocumentIds: ['doc-avail'],
      triggeredVersionIds: ['ver-avail'],
    });

    expect(prisma.documentVersion.update).toHaveBeenCalledTimes(1);
    expect(prisma.documentVersion.update).toHaveBeenCalledWith({
      where: { id: 'ver-avail' },
      data: { status: 'pending', statusError: null, statusChangedAt: expect.any(Date) },
    });

    expect(outbox.recordLifecycleEvent).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({
        eventType: 'space.reindex',
        actionOverride: 'reindex',
        schoolId: 'school-1',
        spaceId: 'space-1',
        documentId: 'doc-avail',
        versionId: 'ver-avail',
        versionNo: 2,
        storageKey: 'spaces/space-1/docs/doc-avail/v2.pdf',
        checksum: 'a'.repeat(64),
        languageHint: 'fr',
        accessRules: [{ type: 'school', targetId: 'school-1' }],
      }),
    );
    expect(dispatcher.notifyPendingEvents).toHaveBeenCalledTimes(1);
  });

  it('rejects unknown spaces (404), wrong schools (403), and deactivated schools (400)', async () => {
    prisma.$queryRaw.mockResolvedValueOnce([]);
    await expect(service.triggerSpace('missing', manager())).rejects.toBeInstanceOf(NotFoundException);

    await expect(service.triggerSpace('space-1', manager('school-2'))).rejects.toBeInstanceOf(ForbiddenException);

    prisma.school.findUnique.mockResolvedValueOnce({ status: 'deactivated' });
    await expect(service.triggerSpace('space-1', manager())).rejects.toBeInstanceOf(BadRequestException);
  });

  it('scheduled sweep queues stale un-outboxed pending versions once and skips tracked uploads', async () => {
    prisma.space.findMany.mockResolvedValueOnce([{ id: 'space-1' }]);
    prisma.document.findMany.mockResolvedValueOnce([
      {
        id: 'doc-untracked',
        currentVersion: {
          id: 'ver-untracked',
          versionNo: 1,
          storageKey: 'spaces/space-1/docs/doc-untracked/v1.pdf',
          mimeType: 'application/pdf',
          checksum: 'c'.repeat(64),
          status: 'pending',
        },
        access: [{ targetType: 'role', targetId: 'role-1' }],
      },
      {
        id: 'doc-already-queued',
        currentVersion: {
          id: 'ver-already-queued',
          versionNo: 1,
          storageKey: 'spaces/space-1/docs/doc-already-queued/v1.pdf',
          mimeType: 'application/pdf',
          checksum: 'd'.repeat(64),
          status: 'pending',
        },
        access: [],
      },
    ]);
    prisma.documentOutboxEvent.findMany.mockResolvedValueOnce([
      { versionId: 'ver-already-queued', status: 'pending' },
    ]);

    const triggered = await service.runScheduledSweep();

    expect(triggered).toBe(1);
    expect(outbox.recordLifecycleEvent).toHaveBeenCalledTimes(1);
    expect(outbox.recordLifecycleEvent).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({
        eventType: 'space.reindex',
        actionOverride: 'index',
        documentId: 'doc-untracked',
        versionId: 'ver-untracked',
        languageHint: 'fr',
        accessRules: [{ type: 'role', targetId: 'role-1' }],
      }),
    );
    expect(dispatcher.notifyPendingEvents).toHaveBeenCalledTimes(1);
  });

  describe('collection and school-wide admin reindex (#238)', () => {
    it('enforces PLATFORM_ADMIN vs SCHOOL_ADMIN scope and delegates with MockRagService', async () => {
      const { MockRagService } = await import('../../rag-client/mock-rag.service.js');
      const ragService = new MockRagService();
      const adminService = new SpaceIndexingTriggerService(
        prisma as unknown as PrismaService,
        outbox as unknown as DocumentOutboxService,
        dispatcher as unknown as DocumentOutboxDispatcher,
        undefined,
        ragService,
      );

      prisma.document.findMany.mockResolvedValueOnce([
        {
          id: '11111111-1111-4111-8111-111111111111',
          spaceId: '22222222-2222-4222-8222-222222222222',
          space: { schoolId: '33333333-3333-4333-8333-333333333333', language: 'fr' },
          currentVersion: {
            id: '44444444-4444-4444-8444-444444444444',
            versionNo: 1,
            storageKey: 'schools/s1/spaces/sp1/doc1/v1.pdf',
            mimeType: 'application/pdf',
            checksum: 'e'.repeat(64),
          },
          versions: [],
          access: [{ targetType: 'school', targetId: '33333333-3333-4333-8333-333333333333' }],
        },
      ]);

      const platformAdmin = {
        id: '55555555-5555-4555-8555-555555555555',
        email: 'root@orvia.edu',
        fullName: 'Root Admin',
        status: 'ACTIVE',
        isPlatformAdmin: true,
        role: 'PLATFORM_ADMIN',
        roles: ['PLATFORM_ADMIN'],
        permissions: ['*'],
        schoolId: '',
        schoolIds: [],
        sessionId: 'sess-root',
        assignments: [{ role: 'PLATFORM_ADMIN', scope: 'platform', schoolId: '', schoolStatus: 'active', groupId: null, permissions: ['*'] }],
      } as AuthenticatedUser;

      const schoolAdmin = {
        id: '66666666-6666-4666-8666-666666666666',
        email: 'admin@s1.edu',
        fullName: 'School Admin',
        status: 'ACTIVE',
        isPlatformAdmin: false,
        role: 'SCHOOL_ADMIN',
        roles: ['SCHOOL_ADMIN'],
        permissions: ['documents:manage'],
        schoolId: '33333333-3333-4333-8333-333333333333',
        schoolIds: ['33333333-3333-4333-8333-333333333333'],
        sessionId: 'sess-sa',
        assignments: [
          {
            role: 'SCHOOL_ADMIN',
            scope: 'school',
            schoolId: '33333333-3333-4333-8333-333333333333',
            schoolStatus: 'active',
            groupId: null,
            permissions: ['documents:manage'],
          },
        ],
      } as AuthenticatedUser;

      await expect(adminService.triggerCollectionReindex(manager(), { schoolId: 'school-1' })).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      await expect(adminService.triggerCollectionReindex(schoolAdmin, {})).rejects.toBeInstanceOf(ForbiddenException);
      await expect(
        adminService.triggerCollectionReindex(schoolAdmin, {
          schoolId: '33333333-3333-4333-8333-333333333333',
          buildMode: 'blue_green',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);

      const paAccepted = await adminService.triggerCollectionReindex(platformAdmin, {
        embeddingModel: 'bge-m3',
        chunkSizeTokens: 256,
        chunkOverlapTokens: 32,
      });
      expect(paAccepted.buildMode).toBe('blue_green');
      expect(paAccepted.totalJobs).toBe(1);

      await expect(adminService.getCollectionReindexStatus(paAccepted.reindexId, schoolAdmin)).rejects.toBeInstanceOf(
        ForbiddenException,
      );

      prisma.document.findMany.mockResolvedValueOnce([]);
      const saAccepted = await adminService.triggerCollectionReindex(schoolAdmin, {
        schoolId: '33333333-3333-4333-8333-333333333333',
      });
      expect(saAccepted.buildMode).toBe('in_place');
      expect(saAccepted.schoolId).toBe('33333333-3333-4333-8333-333333333333');
    });
  });
});
