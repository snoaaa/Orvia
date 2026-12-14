import { ForbiddenException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthenticatedUser } from '../../auth/types/authenticated-user.js';
import { computeRagCostFromUsage, type RagConfig } from '../../config/rag.config.js';
import type { PrismaService } from '../../database/prisma.service.js';
import type { RagAnswerResponse } from '../../rag-client/rag-client.types.js';
import { RagContractError } from '../../rag-client/rag-contract.error.js';
import { extractMetricsFromRagAnswer, RagPerformanceService } from './rag-performance.service.js';

describe('RagPerformanceService (#89, #264)', () => {
  let service: RagPerformanceService;
  let mockPrisma: {
    ragRequestMetric: {
      findMany: ReturnType<typeof vi.fn>;
      upsert: ReturnType<typeof vi.fn>;
    };
  };
  let mockConfigService: ConfigService;

  const schoolAdminActor: AuthenticatedUser = {
    id: 'user-admin',
    sessionId: 'session-1',
    email: 'admin@school-a.edu',
    fullName: 'School Admin',
    status: 'ACTIVE',
    isPlatformAdmin: false,
    permissions: ['metrics:view'],
    schoolIds: ['school-a'],
    assignments: [
      {
        role: 'SCHOOL_ADMIN',
        scope: 'school',
        schoolId: 'school-a',
        schoolStatus: 'active',
        groupId: null,
        permissions: ['metrics:view'],
      },
    ],
  };

  const platformAdminActor: AuthenticatedUser = {
    id: 'user-platform',
    sessionId: 'session-2',
    email: 'platform@orvia.com',
    fullName: 'Platform Admin',
    status: 'ACTIVE',
    isPlatformAdmin: true,
    permissions: ['*'],
    schoolIds: [],
    assignments: [
      {
        role: 'PLATFORM_ADMIN',
        scope: 'platform',
        schoolId: null,
        schoolStatus: null,
        groupId: null,
        permissions: ['*'],
      },
    ],
  };

  beforeEach(() => {
    mockPrisma = {
      ragRequestMetric: {
        findMany: vi.fn().mockResolvedValue([]),
        upsert: vi.fn().mockImplementation(async ({ create }) => ({
          ...create,
          createdAt: new Date(),
          updatedAt: new Date(),
        })),
      },
    };
    const ragCfg: Partial<RagConfig> = {
      pricing: {
        defaultInputPer1mUsd: 0.14,
        defaultOutputPer1mUsd: 0.28,
        models: {
          'deepseek-chat': { inputPer1mUsd: 0.14, outputPer1mUsd: 0.28 },
          'gpt-4o-mini': { inputPer1mUsd: 0.15, outputPer1mUsd: 0.6 },
          'mock-rag-v1': { inputPer1mUsd: 0, outputPer1mUsd: 0 },
        },
      },
    };
    mockConfigService = {
      get: vi.fn().mockReturnValue(ragCfg),
    } as unknown as ConfigService;

    service = new RagPerformanceService(mockPrisma as unknown as PrismaService, mockConfigService);
  });

  it('queries persisted metrics scoped to school admin schools', async () => {
    const now = new Date();
    mockPrisma.ragRequestMetric.findMany.mockResolvedValueOnce([
      {
        id: 'm-1',
        messageId: 'msg-1',
        modelUsed: 'deepseek-chat',
        latencyTotalMs: 640,
        retrievalMs: 120,
        rerankMs: 40,
        generationMs: 480,
        tokensIn: 1000,
        tokensOut: 250,
        cost: 0.00021,
        chunksRetrieved: 8,
        chunksUsed: 3,
        citationsValid: 2,
        citationsInvalid: 0,
        insufficientEvidence: false,
        status: 'success',
        errorCode: null,
        createdAt: now,
        updatedAt: now,
      },
    ]);

    const metrics = await service.findAllMetrics({ schoolId: 'school-a', model: 'deepseek-chat' }, schoolAdminActor);
    expect(metrics).toHaveLength(1);
    expect(metrics[0].modelUsed).toBe('deepseek-chat');
    expect(mockPrisma.ragRequestMetric.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          modelUsed: 'deepseek-chat',
          message: {
            deletedAt: null,
            conversation: {
              deletedAt: null,
              space: { schoolId: 'school-a' },
            },
          },
        }),
      }),
    );
  });

  it('throws 403 Forbidden when school admin queries metrics for another school', async () => {
    await expect(service.findAllMetrics({ schoolId: 'school-other' }, schoolAdminActor)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(mockPrisma.ragRequestMetric.findMany).not.toHaveBeenCalled();
  });

  it('allows platform admin to view metrics for any school or across all schools', async () => {
    await service.findAllMetrics({ schoolId: 'school-other' }, platformAdminActor);
    expect(mockPrisma.ragRequestMetric.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          message: {
            deletedAt: null,
            conversation: {
              deletedAt: null,
              space: { schoolId: 'school-other' },
            },
          },
        }),
      }),
    );

    await service.findAllMetrics({}, platformAdminActor);
    expect(mockPrisma.ragRequestMetric.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          message: {
            deletedAt: null,
            conversation: {
              deletedAt: null,
            },
          },
        }),
      }),
    );
  });

  it('computes cost from configured token prices and persists recordMetric via upsert', async () => {
    const cost = computeRagCostFromUsage({
      modelUsed: 'deepseek-chat',
      tokensIn: 1000,
      tokensOut: 500,
      pricing: {
        defaultInputPer1mUsd: 0.14,
        defaultOutputPer1mUsd: 0.28,
        models: { 'deepseek-chat': { inputPer1mUsd: 0.14, outputPer1mUsd: 0.28 } },
      },
    });
    expect(cost).toBe(0.00028);

    const recorded = await service.recordMetric({
      messageId: 'msg-123',
      modelUsed: 'deepseek-chat',
      latencyTotalMs: 750.4,
      retrievalMs: 120.2,
      rerankMs: 30.8,
      generationMs: 599.4,
      tokensIn: 1000,
      tokensOut: 500,
      chunksRetrieved: 10,
      chunksUsed: 3,
      citationsValid: 3,
      citationsInvalid: 0,
      insufficientEvidence: false,
      status: 'success',
    });

    expect(recorded.messageId).toBe('msg-123');
    expect(recorded.latencyTotalMs).toBe(750);
    expect(recorded.cost).toBe(0.00028);
    expect(mockPrisma.ragRequestMetric.upsert).toHaveBeenCalledTimes(1);
  });

  it('maps RagAnswerResponse metrics and stageTimingsMs fallback accurately (#264)', async () => {
    const answerWithMetrics: RagAnswerResponse = {
      contractVersion: '1.0',
      requestId: 'req-264-ok',
      id: 'msg-264-1',
      conversationId: 'conv-264-1',
      role: 'assistant',
      content: 'Les cours reprennent le 2 septembre [1].',
      modelUsed: 'deepseek-chat',
      status: 'done',
      notEnoughEvidence: false,
      citations: [
        {
          id: 'cit-1',
          marker: 1,
          documentId: 'doc-1',
          versionId: 'ver-1',
          documentName: 'calendrier.pdf',
          versionNumber: 1,
          pageOrImageId: 'page-1',
          excerpt: 'Rentrée le 2 septembre.',
          available: true,
        },
      ],
      metrics: {
        modelUsed: 'deepseek-chat',
        latencyTotalMs: 912.6,
        retrievalMs: 140.2,
        rerankMs: 52.4,
        generationMs: 720.0,
        tokensIn: 2000,
        tokensOut: 500,
        cost: 0,
        chunksRetrieved: 12,
        chunksUsed: 4,
        citationsValid: 1,
        citationsInvalid: 0,
        insufficientEvidence: false,
        status: 'success',
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const persisted = await service.recordFromRagAnswer({
      messageId: 'msg-264-1',
      answer: answerWithMetrics,
    });
    expect(persisted.latencyTotalMs).toBe(913);
    expect(persisted.retrievalMs).toBe(140);
    expect(persisted.rerankMs).toBe(52);
    expect(persisted.generationMs).toBe(720);
    expect(persisted.tokensIn).toBe(2000);
    expect(persisted.tokensOut).toBe(500);
    expect(persisted.cost).toBe(0.00042);

    // Fallback extraction when metrics block is omitted
    const extractedFallback = extractMetricsFromRagAnswer({
      answer: {
        ...answerWithMetrics,
        metrics: null,
        parameters: {
          fallbackUsed: true,
          stageTimingsMs: { receive: 2, rewrite: 15, embed: 10, dense: 20, sparse: 8, fusion: 5, rerank: 30, assemble: 5, generate: 300, verify: 5 },
        },
      },
    });
    expect(extractedFallback.retrievalMs).toBe(60);
    expect(extractedFallback.rerankMs).toBe(30);
    expect(extractedFallback.generationMs).toBe(310);
    expect(extractedFallback.latencyTotalMs).toBe(400);
    expect(extractedFallback.status).toBe('fallback');
  });

  it('records failures and timeouts with their errorCode (#264)', async () => {
    const timeoutErr = new RagContractError({
      errorCode: 'RAG_TIMEOUT',
      message: 'Upstream timed out',
      requestId: 'req-timeout',
    });
    const timeoutRow = await service.recordFailure({
      messageId: 'msg-fail-1',
      error: timeoutErr,
      latencyTotalMs: 8012.3,
    });
    expect(timeoutRow.status).toBe('timeout');
    expect(timeoutRow.errorCode).toBe('RAG_TIMEOUT');
    expect(timeoutRow.latencyTotalMs).toBe(8012);
    expect(timeoutRow.cost).toBe(0);

    const availErr = new RagContractError({
      errorCode: 'RAG_STORE_UNAVAILABLE',
      message: 'Qdrant unavailable',
      requestId: 'req-down',
    });
    const errRow = await service.recordFailure({
      messageId: 'msg-fail-2',
      error: availErr,
      latencyTotalMs: 120,
    });
    expect(errRow.status).toBe('error');
    expect(errRow.errorCode).toBe('RAG_STORE_UNAVAILABLE');
  });
});
