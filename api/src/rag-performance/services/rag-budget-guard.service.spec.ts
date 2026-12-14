import { ForbiddenException, Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthenticatedUser } from '../../auth/types/authenticated-user.js';
import {
  resolveRagBudgetFallbackFromEnv,
  resolveRagLimitsFromEnv,
  type RagConfig,
} from '../../config/rag.config.js';
import type { PrismaService } from '../../database/prisma.service.js';
import type { FetchLike } from '../../rag-client/http-rag.client.js';
import type { RagQueryRequest } from '../../rag-client/rag-client.types.js';
import { RagContractError } from '../../rag-client/rag-contract.error.js';
import { RagBudgetGuardService } from './rag-budget-guard.service.js';

describe('RagBudgetGuardService (#265)', () => {
  let mockPrisma: {
    message: {
      count: ReturnType<typeof vi.fn>;
    };
    ragRequestMetric: {
      aggregate: ReturnType<typeof vi.fn>;
      count: ReturnType<typeof vi.fn>;
    };
    $queryRaw: ReturnType<typeof vi.fn>;
  };

  const makeConfigService = (overrides?: Partial<RagConfig>): ConfigService =>
    ({
      get: vi.fn((key: string) => {
        if (key !== 'rag') return undefined;
        return {
          limits: {
            dailyUserQuestionLimit: 5,
            dailySchoolQuestionLimit: 20,
            dailyBudgetUsd: 1.0,
            dailyBudgetWarnRatio: 0.7,
          },
          budgetFallback: {
            enabled: false,
            url: null,
            serviceToken: null,
            timeoutMs: 2000,
          },
          ...overrides,
        };
      }),
    }) as unknown as ConfigService;

  const platformAdmin: AuthenticatedUser = {
    id: 'platform-admin',
    sessionId: 'sess-p',
    email: 'root@orvia.internal',
    fullName: 'Platform Admin',
    status: 'ACTIVE',
    isPlatformAdmin: true,
    permissions: ['*'],
    schoolIds: [],
    assignments: [],
  };

  const schoolAdmin: AuthenticatedUser = {
    id: 'school-admin',
    sessionId: 'sess-s',
    email: 'admin@school-1.edu',
    fullName: 'School One Admin',
    status: 'ACTIVE',
    isPlatformAdmin: false,
    permissions: ['metrics:view'],
    schoolIds: ['school-1'],
    assignments: [
      {
        role: 'SCHOOL_ADMIN',
        scope: 'school',
        schoolId: 'school-1',
        schoolStatus: 'active',
        groupId: null,
        permissions: ['metrics:view'],
      },
    ],
  };

  beforeEach(() => {
    mockPrisma = {
      message: {
        count: vi.fn().mockResolvedValue(0),
      },
      ragRequestMetric: {
        aggregate: vi.fn().mockResolvedValue({ _sum: { cost: 0 } }),
        count: vi.fn().mockResolvedValue(0),
      },
      $queryRaw: vi.fn().mockResolvedValue([]),
    };
  });

  describe('config env parsing', () => {
    it('parses configurable limits and supports disabling via 0 or unlimited', () => {
      const defaults = resolveRagLimitsFromEnv({});
      expect(defaults).toEqual({
        dailyUserQuestionLimit: 100,
        dailySchoolQuestionLimit: 2000,
        dailyBudgetUsd: 10,
        dailyBudgetWarnRatio: 0.7,
      });

      const custom = resolveRagLimitsFromEnv({
        RAG_DAILY_USER_QUESTION_LIMIT: '25',
        RAG_DAILY_SCHOOL_QUESTION_LIMIT: 'unlimited',
        RAG_DAILY_BUDGET_USD: '42.5',
        RAG_DAILY_BUDGET_WARN_RATIO: '0.8',
      });
      expect(custom).toEqual({
        dailyUserQuestionLimit: 25,
        dailySchoolQuestionLimit: null,
        dailyBudgetUsd: 42.5,
        dailyBudgetWarnRatio: 0.8,
      });

      const disabled = resolveRagLimitsFromEnv({
        RAG_DAILY_USER_QUESTION_LIMIT: '0',
        RAG_DAILY_BUDGET_USD: '0',
      });
      expect(disabled.dailyUserQuestionLimit).toBeNull();
      expect(disabled.dailyBudgetUsd).toBeNull();

      const fb = resolveRagBudgetFallbackFromEnv({
        RAG_BUDGET_FALLBACK_URL: 'http://127.0.0.1:8091/',
        RAG_BUDGET_FALLBACK_SERVICE_TOKEN: 'fb-secret',
        RAG_BUDGET_FALLBACK_TIMEOUT_MS: '4500',
      });
      expect(fb).toEqual({
        enabled: true,
        url: 'http://127.0.0.1:8091',
        serviceToken: 'fb-secret',
        timeoutMs: 4500,
      });
    });
  });

  describe('evaluateBeforeQuery', () => {
    it('allows requests under user, school, and spend thresholds', async () => {
      mockPrisma.message.count.mockResolvedValueOnce(2).mockResolvedValueOnce(6);
      mockPrisma.ragRequestMetric.aggregate.mockResolvedValueOnce({ _sum: { cost: 0.25 } });

      const service = new RagBudgetGuardService(mockPrisma as unknown as PrismaService, makeConfigService());
      const result = await service.evaluateBeforeQuery({
        userId: 'user-1',
        schoolId: 'school-1',
        conversationId: '00000000-0000-4000-8000-000000000001',
        messageId: '00000000-0000-4000-8000-000000000002',
        language: 'en',
        excludeMessageIds: ['exclude-1'],
      });

      expect(result.decision).toBe('allow');
      expect(result.warningReached).toBe(false);
      expect(result.budgetExceeded).toBe(false);
      expect(result.userQuestionsToday).toBe(2);
      expect(result.schoolQuestionsToday).toBe(6);
      expect(result.dailySpendUsd).toBe(0.25);
    });

    it('blocks with a clear localized message (not an error) when per-user daily limit is reached', async () => {
      mockPrisma.message.count.mockResolvedValueOnce(5).mockResolvedValueOnce(5);
      mockPrisma.ragRequestMetric.aggregate.mockResolvedValueOnce({ _sum: { cost: 0.1 } });

      const service = new RagBudgetGuardService(mockPrisma as unknown as PrismaService, makeConfigService());
      const result = await service.evaluateBeforeQuery({
        userId: 'user-1',
        schoolId: 'school-1',
        conversationId: '00000000-0000-4000-8000-000000000001',
        messageId: '00000000-0000-4000-8000-000000000002',
        language: 'fr',
      });

      expect(result.decision).toBe('block');
      expect(result.limitScope).toBe('user');
      expect(result.blockedAnswer).toBeDefined();
      expect(result.blockedAnswer?.status).toBe('done');
      expect(result.blockedAnswer?.notEnoughEvidence).toBe(true);
      expect(result.blockedAnswer?.citations).toEqual([]);
      expect(result.blockedAnswer?.modelUsed).toBe('policy-budget-limit');
      expect(result.blockedAnswer?.content).toContain('limite quotidienne');
      expect(result.blockedAnswer?.content).toContain('(5)');
    });

    it('blocks when per-school daily limit is reached even if user is below user limit', async () => {
      mockPrisma.message.count.mockResolvedValueOnce(1).mockResolvedValueOnce(20);
      mockPrisma.ragRequestMetric.aggregate.mockResolvedValueOnce({ _sum: { cost: 0.2 } });

      const service = new RagBudgetGuardService(mockPrisma as unknown as PrismaService, makeConfigService());
      const result = await service.evaluateBeforeQuery({
        userId: 'user-2',
        schoolId: 'school-1',
        conversationId: '00000000-0000-4000-8000-000000000001',
        messageId: '00000000-0000-4000-8000-000000000002',
        language: 'en',
      });

      expect(result.decision).toBe('block');
      expect(result.limitScope).toBe('school');
      expect(result.blockedAnswer?.status).toBe('done');
      expect(result.blockedAnswer?.content).toContain('Your school has reached its daily question limit');
      expect(result.blockedAnswer?.content).toContain('(20)');
    });

    it('logs a structured warning at 70% global daily budget while still allowing requests', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      mockPrisma.message.count.mockResolvedValueOnce(0).mockResolvedValueOnce(0);
      mockPrisma.ragRequestMetric.aggregate.mockResolvedValueOnce({ _sum: { cost: 0.72 } });

      try {
        const service = new RagBudgetGuardService(mockPrisma as unknown as PrismaService, makeConfigService());
        const result = await service.evaluateBeforeQuery({
          userId: 'user-1',
          schoolId: 'school-1',
          conversationId: '00000000-0000-4000-8000-000000000001',
          messageId: '00000000-0000-4000-8000-000000000002',
          language: 'en',
        });

        expect(result.decision).toBe('allow');
        expect(result.warningReached).toBe(true);
        expect(result.budgetExceeded).toBe(false);
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(warnSpy.mock.calls[0]?.[0]).toMatchObject({
          stage: 'rag_budget_guard',
          result: 'ok',
          guardAction: 'warning',
        });
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('returns a friendly message at 100% global daily budget when no fallback provider is configured', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      mockPrisma.message.count.mockResolvedValueOnce(0).mockResolvedValueOnce(0);
      mockPrisma.ragRequestMetric.aggregate.mockResolvedValueOnce({ _sum: { cost: 1.0 } });

      try {
        const service = new RagBudgetGuardService(mockPrisma as unknown as PrismaService, makeConfigService());
        const result = await service.evaluateBeforeQuery({
          userId: 'user-1',
          schoolId: 'school-1',
          conversationId: '00000000-0000-4000-8000-000000000001',
          messageId: '00000000-0000-4000-8000-000000000002',
          language: 'en',
        });

        expect(result.decision).toBe('block');
        expect(result.limitScope).toBe('global_budget');
        expect(result.budgetExceeded).toBe(true);
        expect(result.blockedAnswer?.status).toBe('done');
        expect(result.blockedAnswer?.notEnoughEvidence).toBe(true);
        expect(result.blockedAnswer?.modelUsed).toBe('policy-budget-limit');
        expect(result.blockedAnswer?.content).toContain("daily credit has been reached");
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('routes to fallback provider at 100% global daily budget when fallback URL and token are configured', async () => {
      const warnSpy = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      mockPrisma.message.count.mockResolvedValueOnce(0).mockResolvedValueOnce(0);
      mockPrisma.ragRequestMetric.aggregate.mockResolvedValueOnce({ _sum: { cost: 1.25 } });

      try {
        const cfg = makeConfigService({
          budgetFallback: {
            enabled: true,
            url: 'http://127.0.0.1:8091',
            serviceToken: 'fallback-token',
            timeoutMs: 2000,
          },
        });
        const service = new RagBudgetGuardService(mockPrisma as unknown as PrismaService, cfg);
        const result = await service.evaluateBeforeQuery({
          userId: 'user-1',
          schoolId: 'school-1',
          conversationId: '00000000-0000-4000-8000-000000000001',
          messageId: '00000000-0000-4000-8000-000000000002',
          language: 'en',
        });

        expect(result.decision).toBe('fallback');
        expect(result.limitScope).toBe('global_budget');
        expect(result.budgetExceeded).toBe(true);
        expect(warnSpy).toHaveBeenCalledTimes(1);
      } finally {
        warnSpy.mockRestore();
      }
    });
  });

  describe('executeFallbackQuery', () => {
    const sampleRequest: RagQueryRequest = {
      contractVersion: '1.0',
      requestId: 'req-fallback-1',
      conversationId: '00000000-0000-4000-8000-000000000001',
      messageId: '00000000-0000-4000-8000-000000000002',
      question: 'When are exams?',
      spaceIds: ['00000000-0000-4000-8000-000000000003'],
      language: 'en',
      accessFilter: {
        userId: '00000000-0000-4000-8000-000000000004',
        schoolIds: ['00000000-0000-4000-8000-000000000005'],
        roleIds: [],
        groupIds: [],
        spaceIds: ['00000000-0000-4000-8000-000000000003'],
      },
      recentTurns: [],
      rollingSummary: null,
    };

    it('calls configured fallback HTTP /internal/v1/query and stamps fallback flags', async () => {
      const fakeFetch = vi.fn<FetchLike>().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            contractVersion: '1.0',
            requestId: 'req-fallback-1',
            id: sampleRequest.messageId,
            conversationId: sampleRequest.conversationId,
            role: 'assistant',
            content: 'Exams start on Monday.',
            status: 'done',
            notEnoughEvidence: false,
            modelUsed: 'fallback-local-llm',
            citations: [],
            metrics: { modelUsed: 'fallback-local-llm', tokensIn: 100, tokensOut: 20, latencyTotalMs: 250 },
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );

      const service = new RagBudgetGuardService(
        mockPrisma as unknown as PrismaService,
        makeConfigService({
          budgetFallback: {
            enabled: true,
            url: 'http://127.0.0.1:8091',
            serviceToken: 'fb-token',
            timeoutMs: 3000,
          },
        }),
        fakeFetch,
      );

      const answer = await service.executeFallbackQuery(sampleRequest);
      expect(fakeFetch).toHaveBeenCalledWith(
        'http://127.0.0.1:8091/internal/v1/query',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({
            Authorization: 'Bearer fb-token',
            'X-Request-Id': 'req-fallback-1',
          }),
        }),
      );
      expect(answer.modelUsed).toBe('fallback-local-llm');
      expect(answer.parameters).toMatchObject({ fallbackUsed: true, budgetFallbackUsed: true });
    });

    it('maps upstream HTTP failure from fallback provider into RagContractError', async () => {
      const fakeFetch = vi.fn<FetchLike>().mockResolvedValueOnce(
        new Response(
          JSON.stringify({ errorCode: 'RAG_MODEL_UNAVAILABLE', message: 'Fallback down', retryable: true }),
          { status: 503, headers: { 'content-type': 'application/json' } },
        ),
      );

      const service = new RagBudgetGuardService(
        mockPrisma as unknown as PrismaService,
        makeConfigService({
          budgetFallback: {
            enabled: true,
            url: 'http://127.0.0.1:8091',
            serviceToken: 'fb-token',
            timeoutMs: 3000,
          },
        }),
        fakeFetch,
      );

      await expect(service.executeFallbackQuery(sampleRequest)).rejects.toBeInstanceOf(RagContractError);
    });
  });

  describe('getConsumption', () => {
    it('returns global spend, school breakdown, and top consumers for platform admins', async () => {
      mockPrisma.ragRequestMetric.aggregate.mockResolvedValueOnce({ _sum: { cost: 0.75 } });
      mockPrisma.ragRequestMetric.count.mockResolvedValueOnce(12);
      mockPrisma.message.count.mockResolvedValueOnce(14);
      mockPrisma.$queryRaw
        .mockResolvedValueOnce([{ schoolId: 'school-1', schoolName: 'Ecole Centrale', questionsToday: 14n }])
        .mockResolvedValueOnce([
          { schoolId: 'school-1', schoolName: 'Ecole Centrale', requestsToday: 12n, spendUsd: 0.75 },
        ])
        .mockResolvedValueOnce([
          {
            userId: 'user-1',
            email: 'u1@school.edu',
            fullName: 'User One',
            schoolIdsCsv: 'school-1',
            questionsToday: 5n,
          },
        ])
        .mockResolvedValueOnce([
          {
            userId: 'user-1',
            email: 'u1@school.edu',
            fullName: 'User One',
            schoolIdsCsv: 'school-1',
            requestsToday: 5n,
            spendUsd: 0.42,
          },
        ]);

      const service = new RagBudgetGuardService(mockPrisma as unknown as PrismaService, makeConfigService());
      const consumption = await service.getConsumption(platformAdmin, {}, new Date('2026-12-14T15:00:00Z'));

      expect(consumption.date).toBe('2026-12-14');
      expect(consumption.scope).toBe('platform');
      expect(consumption.global).toMatchObject({
        spendUsd: 0.75,
        budgetUsd: 1,
        remainingUsd: 0.25,
        utilizationRatio: 0.75,
        warnThresholdUsd: 0.7,
        warningReached: true,
        budgetExceeded: false,
        questionsToday: 14,
        requestsToday: 12,
      });
      expect(consumption.schools).toHaveLength(1);
      expect(consumption.schools[0]).toMatchObject({
        schoolId: 'school-1',
        questionsToday: 14,
        dailyLimit: 20,
        limitReached: false,
        spendUsd: 0.75,
      });
      expect(consumption.topUsers[0]).toMatchObject({
        userId: 'user-1',
        questionsToday: 5,
        dailyLimit: 5,
        limitReached: true,
        spendUsd: 0.42,
      });
    });

    it('hides global platform spend and enforces school access for school admins', async () => {
      mockPrisma.$queryRaw.mockResolvedValue([]);
      const service = new RagBudgetGuardService(mockPrisma as unknown as PrismaService, makeConfigService());

      await expect(service.getConsumption(schoolAdmin, { schoolId: 'school-other' })).rejects.toBeInstanceOf(
        ForbiddenException,
      );

      const consumption = await service.getConsumption(schoolAdmin, {});
      expect(consumption.scope).toBe('school');
      expect(consumption.global).toBeNull();
    });
  });
});
