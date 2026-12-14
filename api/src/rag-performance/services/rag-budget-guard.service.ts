import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import type { AuthenticatedUser } from '../../auth/types/authenticated-user.js';
import { assertSchoolAccess, schoolsWithPermission } from '../../auth/utils/school-scope.util.js';
import { emitStructuredStageLog, getRequestId, sanitizeRequestId } from '../../common/observability/index.js';
import {
  resolveRagBudgetFallbackFromEnv,
  resolveRagLimitsFromEnv,
  type RagBudgetFallbackConfig,
  type RagConfig,
  type RagLimitsConfig,
} from '../../config/rag.config.js';
import { PrismaService } from '../../database/prisma.service.js';
import type { FetchLike } from '../../rag-client/http-rag.client.js';
import type { RagAnswerResponse, RagLanguage, RagQueryRequest } from '../../rag-client/rag-client.types.js';
import {
  mapTransportErrorToRagError,
  mapUpstreamErrorResponse,
  RagContractError,
} from '../../rag-client/rag-contract.error.js';
import { SUPPORTED_CONTRACT_VERSION, validateRagAnswerResponse } from '../../rag-client/rag-contract.validator.js';
import type { RagConsumptionQueryDto } from '../dto/rag-consumption-query.dto.js';
import {
  RagConsumptionEntity,
  RagConsumptionLimitsEntity,
  RagGlobalConsumptionEntity,
  RagSchoolConsumptionEntity,
  RagUserConsumptionEntity,
} from '../entities/rag-consumption.entity.js';
import { METRICS_PERMISSION } from './rag-summary.service.js';

export type QuotaLimitScope = 'user' | 'school' | 'global_budget';

export interface RagGuardDecision {
  decision: 'allow' | 'fallback' | 'block';
  limitScope?: QuotaLimitScope;
  warningReached: boolean;
  budgetExceeded: boolean;
  userQuestionsToday: number;
  schoolQuestionsToday: number;
  dailySpendUsd: number;
  utilizationRatio: number | null;
  blockedAnswer?: RagAnswerResponse;
}

interface SchoolQuestionRow {
  schoolId: string;
  schoolName: string;
  questionsToday: bigint | number;
}

interface SchoolSpendRow {
  schoolId: string;
  schoolName: string;
  requestsToday: bigint | number;
  spendUsd: number | null;
}

interface UserQuestionRow {
  userId: string;
  email: string;
  fullName: string;
  schoolIdsCsv: string | null;
  questionsToday: bigint | number;
}

interface UserSpendRow {
  userId: string;
  email: string;
  fullName: string;
  schoolIdsCsv: string | null;
  requestsToday: bigint | number;
  spendUsd: number | null;
}

function roundUsd(value: number): number {
  return Math.round(value * 1e8) / 1e8;
}

function roundRatio(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

export function getUtcDayWindow(now: Date = new Date()): {
  dayStart: Date;
  dayEnd: Date;
  dateLabel: string;
} {
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, 0));
  const dayEnd = new Date(dayStart.getTime() + 86_400_000);
  const dateLabel = dayStart.toISOString().slice(0, 10);
  return { dayStart, dayEnd, dateLabel };
}

/**
 * Enforces per-user & per-school daily question quotas and global daily USD spend caps (#265).
 * Emits a structured warning log at 70% budget, serves a clear localized message instead of an error at 100%,
 * routes over-budget requests to an optional configured fallback RAG provider, and exposes daily consumption.
 */
@Injectable()
export class RagBudgetGuardService {
  private readonly logger = new Logger(RagBudgetGuardService.name);
  private readonly fetchImpl: FetchLike;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly configService?: ConfigService,
    @Optional() fetchImpl?: FetchLike,
  ) {
    this.fetchImpl = fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  }

  getLimitsConfig(): RagLimitsConfig {
    return this.configService?.get<RagConfig>('rag')?.limits ?? resolveRagLimitsFromEnv();
  }

  getBudgetFallbackConfig(): RagBudgetFallbackConfig {
    return this.configService?.get<RagConfig>('rag')?.budgetFallback ?? resolveRagBudgetFallbackFromEnv();
  }

  buildFriendlyLimitAnswer(params: {
    limitScope: QuotaLimitScope;
    language: RagLanguage;
    conversationId: string;
    messageId: string;
    requestId?: string | null;
    contractVersion?: string;
    limit?: number | null;
    used?: number;
    fallbackAttempted?: boolean;
    fallbackFailed?: boolean;
  }): RagAnswerResponse {
    const isFrench = params.language === 'fr';
    const limitSuffix = typeof params.limit === 'number' && params.limit > 0 ? ` (${params.limit})` : '';

    let content: string;
    if (params.limitScope === 'user') {
      content = isFrench
        ? `Vous avez atteint votre limite quotidienne de questions${limitSuffix}. Vous pourrez poser de nouvelles questions demain.`
        : `You have reached your daily question limit${limitSuffix}. Please try again tomorrow.`;
    } else if (params.limitScope === 'school') {
      content = isFrench
        ? `Votre établissement a atteint sa limite quotidienne de questions${limitSuffix}. Veuillez réessayer demain.`
        : `Your school has reached its daily question limit${limitSuffix}. Please try again tomorrow.`;
    } else {
      content = isFrench
        ? "Le crédit quotidien de l'assistant IA est temporairement épuisé pour aujourd'hui. Veuillez réessayer demain ou contacter votre administrateur."
        : "The AI assistant's daily credit has been reached for today. Please try again tomorrow or contact your administrator.";
    }

    const nowIso = new Date().toISOString();
    return {
      contractVersion: params.contractVersion ?? SUPPORTED_CONTRACT_VERSION,
      requestId: sanitizeRequestId(params.requestId ?? getRequestId()),
      id: params.messageId,
      conversationId: params.conversationId,
      role: 'assistant',
      content,
      status: 'done',
      notEnoughEvidence: true,
      modelUsed: 'policy-budget-limit',
      citations: [],
      retrievedPassages: [],
      parameters: {
        limitReached: true,
        limitScope: params.limitScope,
        ...(typeof params.used === 'number' ? { limitUsed: params.used } : {}),
        ...(typeof params.limit === 'number' ? { limitMax: params.limit } : {}),
        ...(params.fallbackAttempted ? { fallbackAttempted: true } : {}),
        ...(params.fallbackFailed ? { fallbackFailed: true } : {}),
      },
      metrics: {
        modelUsed: 'policy-budget-limit',
        latencyTotalMs: 0,
        retrievalMs: 0,
        rerankMs: 0,
        generationMs: 0,
        tokensIn: 0,
        tokensOut: 0,
        cost: 0,
        chunksRetrieved: 0,
        chunksUsed: 0,
        citationsValid: 0,
        citationsInvalid: 0,
        insufficientEvidence: true,
        status: 'success',
        errorCode: 'RAG_BUDGET_EXCEEDED',
      },
      createdAt: nowIso,
      updatedAt: nowIso,
    };
  }

  async evaluateBeforeQuery(params: {
    userId: string;
    schoolId: string | null;
    conversationId: string;
    messageId: string;
    language: RagLanguage;
    requestId?: string | null;
    contractVersion?: string;
    excludeMessageIds?: readonly string[];
    now?: Date;
  }): Promise<RagGuardDecision> {
    const limits = this.getLimitsConfig();
    const fallback = this.getBudgetFallbackConfig();
    const { dayStart, dayEnd } = getUtcDayWindow(params.now);
    const excludeIds = (params.excludeMessageIds ?? []).filter(Boolean);
    const requestId = sanitizeRequestId(params.requestId ?? getRequestId());

    const [userQuestionsToday, schoolQuestionsToday, dailySpendUsd] = await Promise.all([
      limits.dailyUserQuestionLimit !== null && typeof this.prisma.message?.count === 'function'
        ? this.prisma.message.count({
            where: {
              role: 'user',
              deletedAt: null,
              createdAt: { gte: dayStart, lt: dayEnd },
              ...(excludeIds.length > 0 ? { id: { notIn: excludeIds } } : {}),
              conversation: { userId: params.userId, deletedAt: null },
            },
          })
        : Promise.resolve(0),
      limits.dailySchoolQuestionLimit !== null &&
      params.schoolId &&
      typeof this.prisma.message?.count === 'function'
        ? this.prisma.message.count({
            where: {
              role: 'user',
              deletedAt: null,
              createdAt: { gte: dayStart, lt: dayEnd },
              ...(excludeIds.length > 0 ? { id: { notIn: excludeIds } } : {}),
              conversation: { deletedAt: null, space: { schoolId: params.schoolId } },
            },
          })
        : Promise.resolve(0),
      limits.dailyBudgetUsd !== null && typeof this.prisma.ragRequestMetric?.aggregate === 'function'
        ? this.prisma.ragRequestMetric
            .aggregate({
              _sum: { cost: true },
              where: { createdAt: { gte: dayStart, lt: dayEnd } },
            })
            .then((agg) => roundUsd(Number(agg._sum?.cost ?? 0)))
        : Promise.resolve(0),
    ]);

    const utilizationRatio =
      limits.dailyBudgetUsd !== null && limits.dailyBudgetUsd > 0
        ? roundRatio(dailySpendUsd / limits.dailyBudgetUsd)
        : null;
    const warningReached =
      utilizationRatio !== null && utilizationRatio >= limits.dailyBudgetWarnRatio;
    const budgetExceeded =
      limits.dailyBudgetUsd !== null && dailySpendUsd >= limits.dailyBudgetUsd;

    if (limits.dailyUserQuestionLimit !== null && userQuestionsToday >= limits.dailyUserQuestionLimit) {
      emitStructuredStageLog(this.logger, {
        stage: 'rag_quota_guard',
        durationMs: 0,
        result: 'rejected',
        level: 'warn',
        requestId,
        message: 'Daily per-user RAG question quota reached',
        meta: {
          guardAction: 'blocked',
          limitScope: 'user',
          userId: params.userId,
          used: userQuestionsToday,
          limit: limits.dailyUserQuestionLimit,
        },
      });
      return {
        decision: 'block',
        limitScope: 'user',
        warningReached,
        budgetExceeded,
        userQuestionsToday,
        schoolQuestionsToday,
        dailySpendUsd,
        utilizationRatio,
        blockedAnswer: this.buildFriendlyLimitAnswer({
          limitScope: 'user',
          language: params.language,
          conversationId: params.conversationId,
          messageId: params.messageId,
          requestId,
          contractVersion: params.contractVersion,
          limit: limits.dailyUserQuestionLimit,
          used: userQuestionsToday,
        }),
      };
    }

    if (
      limits.dailySchoolQuestionLimit !== null &&
      params.schoolId &&
      schoolQuestionsToday >= limits.dailySchoolQuestionLimit
    ) {
      emitStructuredStageLog(this.logger, {
        stage: 'rag_quota_guard',
        durationMs: 0,
        result: 'rejected',
        level: 'warn',
        requestId,
        message: 'Daily per-school RAG question quota reached',
        meta: {
          guardAction: 'blocked',
          limitScope: 'school',
          schoolId: params.schoolId,
          used: schoolQuestionsToday,
          limit: limits.dailySchoolQuestionLimit,
        },
      });
      return {
        decision: 'block',
        limitScope: 'school',
        warningReached,
        budgetExceeded,
        userQuestionsToday,
        schoolQuestionsToday,
        dailySpendUsd,
        utilizationRatio,
        blockedAnswer: this.buildFriendlyLimitAnswer({
          limitScope: 'school',
          language: params.language,
          conversationId: params.conversationId,
          messageId: params.messageId,
          requestId,
          contractVersion: params.contractVersion,
          limit: limits.dailySchoolQuestionLimit,
          used: schoolQuestionsToday,
        }),
      };
    }

    if (budgetExceeded) {
      const hasFallback = Boolean(fallback.enabled && fallback.url && fallback.serviceToken);
      emitStructuredStageLog(this.logger, {
        stage: 'rag_budget_guard',
        durationMs: 0,
        result: hasFallback ? 'ok' : 'rejected',
        level: 'warn',
        requestId,
        message: hasFallback
          ? 'Global daily RAG spend limit reached; routing request to fallback provider'
          : 'Global daily RAG spend limit reached; returning friendly notice without error',
        meta: {
          guardAction: hasFallback ? 'fallback' : 'blocked',
          dailySpendUsd,
          dailyBudgetUsd: limits.dailyBudgetUsd,
          utilizationRatio,
          fallbackConfigured: hasFallback,
        },
      });

      if (hasFallback) {
        return {
          decision: 'fallback',
          limitScope: 'global_budget',
          warningReached: true,
          budgetExceeded: true,
          userQuestionsToday,
          schoolQuestionsToday,
          dailySpendUsd,
          utilizationRatio,
        };
      }

      return {
        decision: 'block',
        limitScope: 'global_budget',
        warningReached: true,
        budgetExceeded: true,
        userQuestionsToday,
        schoolQuestionsToday,
        dailySpendUsd,
        utilizationRatio,
        blockedAnswer: this.buildFriendlyLimitAnswer({
          limitScope: 'global_budget',
          language: params.language,
          conversationId: params.conversationId,
          messageId: params.messageId,
          requestId,
          contractVersion: params.contractVersion,
        }),
      };
    }

    if (warningReached) {
      emitStructuredStageLog(this.logger, {
        stage: 'rag_budget_guard',
        durationMs: 0,
        result: 'ok',
        level: 'warn',
        requestId,
        message: 'Global daily RAG spend crossed warning threshold',
        meta: {
          guardAction: 'warning',
          dailySpendUsd,
          dailyBudgetUsd: limits.dailyBudgetUsd,
          warnRatio: limits.dailyBudgetWarnRatio,
          utilizationRatio,
        },
      });
    }

    return {
      decision: 'allow',
      warningReached,
      budgetExceeded: false,
      userQuestionsToday,
      schoolQuestionsToday,
      dailySpendUsd,
      utilizationRatio,
    };
  }

  /** Routes a budget-capped query to the configured fallback `/internal/v1/query` provider (#265). */
  async executeFallbackQuery(request: RagQueryRequest): Promise<RagAnswerResponse> {
    const fallback = this.getBudgetFallbackConfig();
    const requestId = sanitizeRequestId(request.requestId ?? getRequestId());
    const contractVersion = request.contractVersion ?? SUPPORTED_CONTRACT_VERSION;

    if (!fallback.enabled || !fallback.url || !fallback.serviceToken) {
      throw new RagContractError({
        errorCode: 'RAG_STORE_UNAVAILABLE',
        message: 'Fallback RAG provider is not configured.',
        requestId,
        retryable: false,
      });
    }

    const endpoint = `${fallback.url.replace(/\/+$/, '')}/internal/v1/query`;
    const timeoutController = new AbortController();
    const timeoutHandle = setTimeout(() => timeoutController.abort(), fallback.timeoutMs);
    timeoutHandle.unref?.();

    try {
      const response = await this.fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${fallback.serviceToken}`,
          'Content-Type': 'application/json',
          'X-Request-Id': requestId,
          'X-Orvia-Contract-Version': contractVersion,
        },
        body: JSON.stringify({
          ...request,
          contractVersion,
          requestId,
        }),
        signal: timeoutController.signal,
      });

      const parsedBody = await response.json().catch(() => null);
      if (!response.ok) {
        throw mapUpstreamErrorResponse(response.status, parsedBody, requestId);
      }
      if (!parsedBody || typeof parsedBody !== 'object') {
        throw new RagContractError({
          errorCode: 'RAG_INTERNAL_ERROR',
          message: `Fallback RAG provider returned non-JSON HTTP ${response.status} body`,
          requestId,
          retryable: false,
        });
      }

      const answer = parsedBody as RagAnswerResponse;
      validateRagAnswerResponse(answer, requestId);
      return {
        ...answer,
        parameters: {
          ...answer.parameters,
          fallbackUsed: true,
          budgetFallbackUsed: true,
        },
        ...(answer.metrics
          ? {
              metrics: {
                ...answer.metrics,
                status: 'fallback',
              },
            }
          : {}),
      };
    } catch (err) {
      if (err instanceof RagContractError) {
        throw err;
      }
      throw mapTransportErrorToRagError(err, requestId, 'budget_fallback_query');
    } finally {
      clearTimeout(timeoutHandle);
    }
  }

  /** Returns daily RAG consumption & limit status for platform/school admins (#265). */
  async getConsumption(
    actor: AuthenticatedUser,
    query: RagConsumptionQueryDto = {},
    now: Date = new Date(),
  ): Promise<RagConsumptionEntity> {
    if (query.schoolId) {
      assertSchoolAccess(actor, METRICS_PERMISSION, query.schoolId);
    }
    const scope = schoolsWithPermission(actor, METRICS_PERMISSION);
    const scopeName: 'platform' | 'school' = scope === 'all' ? 'platform' : 'school';
    const limitsConfig = this.getLimitsConfig();
    const fallbackConfig = this.getBudgetFallbackConfig();
    const { dayStart, dayEnd, dateLabel } = getUtcDayWindow(now);

    const limitsEntity = new RagConsumptionLimitsEntity({
      dailyUserQuestionLimit: limitsConfig.dailyUserQuestionLimit,
      dailySchoolQuestionLimit: limitsConfig.dailySchoolQuestionLimit,
      dailyBudgetUsd: limitsConfig.dailyBudgetUsd,
      dailyBudgetWarnRatio: limitsConfig.dailyBudgetWarnRatio,
      fallbackEnabled: Boolean(fallbackConfig.enabled && fallbackConfig.url),
    });

    const resolvedSchools: 'all' | string[] =
      scope === 'all' ? (query.schoolId ? [query.schoolId] : 'all') : query.schoolId ? [query.schoolId] : scope;

    const emptyEntity = new RagConsumptionEntity({
      date: dateLabel,
      scope: scopeName,
      limits: limitsEntity,
      global: null,
      schools: [],
      topUsers: [],
    });

    if (resolvedSchools !== 'all' && resolvedSchools.length === 0) {
      return emptyEntity;
    }

    const schoolFilterSql =
      resolvedSchools === 'all' ? Prisma.empty : Prisma.sql`AND s.school_id IN (${Prisma.join(resolvedSchools)})`;
    const topUsersLimit = Math.min(100, Math.max(1, Math.trunc(query.topUsersLimit ?? 20)));

    const [globalSpendAgg, globalRequestsToday, globalQuestionsToday, schoolQuestions, schoolSpend, userQuestions, userSpend] =
      await Promise.all([
        scope === 'all'
          ? this.prisma.ragRequestMetric.aggregate({
              _sum: { cost: true },
              where: { createdAt: { gte: dayStart, lt: dayEnd } },
            })
          : Promise.resolve(null),
        scope === 'all'
          ? this.prisma.ragRequestMetric.count({
              where: { createdAt: { gte: dayStart, lt: dayEnd } },
            })
          : Promise.resolve(0),
        scope === 'all'
          ? this.prisma.message.count({
              where: {
                role: 'user',
                deletedAt: null,
                createdAt: { gte: dayStart, lt: dayEnd },
                conversation: { deletedAt: null },
              },
            })
          : Promise.resolve(0),
        this.prisma.$queryRaw<SchoolQuestionRow[]>`
          SELECT s.school_id AS schoolId, sch.name AS schoolName, COUNT(*) AS questionsToday
          FROM messages m
          JOIN conversations c ON c.id = m.conversation_id
          JOIN spaces s ON s.id = c.space_id
          JOIN schools sch ON sch.id = s.school_id
          WHERE m.role = 'user'
            AND m.deleted_at IS NULL
            AND c.deleted_at IS NULL
            AND m.created_at >= ${dayStart}
            AND m.created_at < ${dayEnd}
            ${schoolFilterSql}
          GROUP BY s.school_id, sch.name`,
        this.prisma.$queryRaw<SchoolSpendRow[]>`
          SELECT s.school_id AS schoolId, sch.name AS schoolName,
                 COUNT(*) AS requestsToday, COALESCE(SUM(rm.cost), 0) AS spendUsd
          FROM rag_request_metrics rm
          JOIN messages m ON m.id = rm.message_id
          JOIN conversations c ON c.id = m.conversation_id
          JOIN spaces s ON s.id = c.space_id
          JOIN schools sch ON sch.id = s.school_id
          WHERE m.deleted_at IS NULL
            AND c.deleted_at IS NULL
            AND rm.created_at >= ${dayStart}
            AND rm.created_at < ${dayEnd}
            ${schoolFilterSql}
          GROUP BY s.school_id, sch.name`,
        this.prisma.$queryRaw<UserQuestionRow[]>`
          SELECT u.id AS userId, u.email AS email, u.full_name AS fullName,
                 GROUP_CONCAT(DISTINCT s.school_id) AS schoolIdsCsv,
                 COUNT(*) AS questionsToday
          FROM messages m
          JOIN conversations c ON c.id = m.conversation_id
          JOIN spaces s ON s.id = c.space_id
          JOIN users u ON u.id = c.user_id
          WHERE m.role = 'user'
            AND m.deleted_at IS NULL
            AND c.deleted_at IS NULL
            AND m.created_at >= ${dayStart}
            AND m.created_at < ${dayEnd}
            ${schoolFilterSql}
          GROUP BY u.id, u.email, u.full_name`,
        this.prisma.$queryRaw<UserSpendRow[]>`
          SELECT u.id AS userId, u.email AS email, u.full_name AS fullName,
                 GROUP_CONCAT(DISTINCT s.school_id) AS schoolIdsCsv,
                 COUNT(*) AS requestsToday, COALESCE(SUM(rm.cost), 0) AS spendUsd
          FROM rag_request_metrics rm
          JOIN messages m ON m.id = rm.message_id
          JOIN conversations c ON c.id = m.conversation_id
          JOIN spaces s ON s.id = c.space_id
          JOIN users u ON u.id = c.user_id
          WHERE m.deleted_at IS NULL
            AND c.deleted_at IS NULL
            AND rm.created_at >= ${dayStart}
            AND rm.created_at < ${dayEnd}
            ${schoolFilterSql}
          GROUP BY u.id, u.email, u.full_name`,
      ]);

    let globalEntity: RagGlobalConsumptionEntity | null = null;
    if (scope === 'all' && globalSpendAgg) {
      const spendUsd = roundUsd(Number(globalSpendAgg._sum?.cost ?? 0));
      const budgetUsd = limitsConfig.dailyBudgetUsd;
      const remainingUsd = budgetUsd !== null ? roundUsd(Math.max(0, budgetUsd - spendUsd)) : null;
      const util = budgetUsd !== null && budgetUsd > 0 ? roundRatio(spendUsd / budgetUsd) : null;
      const warnThresholdUsd =
        budgetUsd !== null ? roundUsd(budgetUsd * limitsConfig.dailyBudgetWarnRatio) : null;
      globalEntity = new RagGlobalConsumptionEntity({
        spendUsd,
        budgetUsd,
        remainingUsd,
        utilizationRatio: util,
        warnThresholdUsd,
        warningReached: util !== null && util >= limitsConfig.dailyBudgetWarnRatio,
        budgetExceeded: budgetUsd !== null && spendUsd >= budgetUsd,
        questionsToday: globalQuestionsToday,
        requestsToday: globalRequestsToday,
      });
    }

    const schoolMap = new Map<
      string,
      { schoolId: string; schoolName: string; questionsToday: number; requestsToday: number; spendUsd: number }
    >();
    for (const row of schoolQuestions) {
      schoolMap.set(row.schoolId, {
        schoolId: row.schoolId,
        schoolName: row.schoolName,
        questionsToday: Number(row.questionsToday ?? 0),
        requestsToday: 0,
        spendUsd: 0,
      });
    }
    for (const row of schoolSpend) {
      const existing = schoolMap.get(row.schoolId) ?? {
        schoolId: row.schoolId,
        schoolName: row.schoolName,
        questionsToday: 0,
        requestsToday: 0,
        spendUsd: 0,
      };
      existing.requestsToday = Number(row.requestsToday ?? 0);
      existing.spendUsd = roundUsd(Number(row.spendUsd ?? 0));
      schoolMap.set(row.schoolId, existing);
    }

    const schoolLimit = limitsConfig.dailySchoolQuestionLimit;
    const schools = [...schoolMap.values()]
      .map(
        (entry) =>
          new RagSchoolConsumptionEntity({
            schoolId: entry.schoolId,
            schoolName: entry.schoolName,
            questionsToday: entry.questionsToday,
            dailyLimit: schoolLimit,
            utilizationRatio: schoolLimit !== null ? roundRatio(entry.questionsToday / schoolLimit) : null,
            limitReached: schoolLimit !== null && entry.questionsToday >= schoolLimit,
            requestsToday: entry.requestsToday,
            spendUsd: entry.spendUsd,
          }),
      )
      .sort((a, b) => b.spendUsd - a.spendUsd || b.questionsToday - a.questionsToday);

    const userMap = new Map<
      string,
      {
        userId: string;
        email: string;
        fullName: string;
        schoolIds: Set<string>;
        questionsToday: number;
        requestsToday: number;
        spendUsd: number;
      }
    >();
    const addSchoolIds = (set: Set<string>, csv: string | null | undefined) => {
      if (!csv) return;
      for (const part of String(csv).split(',')) {
        const cleaned = part.trim();
        if (cleaned) set.add(cleaned);
      }
    };
    for (const row of userQuestions) {
      const entry = userMap.get(row.userId) ?? {
        userId: row.userId,
        email: row.email,
        fullName: row.fullName,
        schoolIds: new Set<string>(),
        questionsToday: 0,
        requestsToday: 0,
        spendUsd: 0,
      };
      addSchoolIds(entry.schoolIds, row.schoolIdsCsv);
      entry.questionsToday = Number(row.questionsToday ?? 0);
      userMap.set(row.userId, entry);
    }
    for (const row of userSpend) {
      const entry = userMap.get(row.userId) ?? {
        userId: row.userId,
        email: row.email,
        fullName: row.fullName,
        schoolIds: new Set<string>(),
        questionsToday: 0,
        requestsToday: 0,
        spendUsd: 0,
      };
      addSchoolIds(entry.schoolIds, row.schoolIdsCsv);
      entry.requestsToday = Number(row.requestsToday ?? 0);
      entry.spendUsd = roundUsd(Number(row.spendUsd ?? 0));
      userMap.set(row.userId, entry);
    }

    const userLimit = limitsConfig.dailyUserQuestionLimit;
    const topUsers = [...userMap.values()]
      .map(
        (entry) =>
          new RagUserConsumptionEntity({
            userId: entry.userId,
            email: entry.email,
            fullName: entry.fullName,
            schoolIds: [...entry.schoolIds].sort(),
            questionsToday: entry.questionsToday,
            dailyLimit: userLimit,
            utilizationRatio: userLimit !== null ? roundRatio(entry.questionsToday / userLimit) : null,
            limitReached: userLimit !== null && entry.questionsToday >= userLimit,
            requestsToday: entry.requestsToday,
            spendUsd: entry.spendUsd,
          }),
      )
      .sort((a, b) => b.questionsToday - a.questionsToday || b.spendUsd - a.spendUsd)
      .slice(0, topUsersLimit);

    return new RagConsumptionEntity({
      date: dateLabel,
      scope: scopeName,
      limits: limitsEntity,
      global: globalEntity,
      schools,
      topUsers,
    });
  }
}
