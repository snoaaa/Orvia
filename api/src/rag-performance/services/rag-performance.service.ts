import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import type { AuthenticatedUser } from '../../auth/types/authenticated-user.js';
import { assertSchoolAccess, schoolsWithPermission } from '../../auth/utils/school-scope.util.js';
import { emitStructuredStageLog, getRequestId } from '../../common/observability/index.js';
import {
  computeRagCostFromUsage,
  getDefaultRagPricingConfig,
  type RagConfig,
  type RagPricingConfig,
} from '../../config/rag.config.js';
import { PrismaService } from '../../database/prisma.service.js';
import type { RagAnswerResponse, RagMetricStatus } from '../../rag-client/rag-client.types.js';
import { RagContractError } from '../../rag-client/rag-contract.error.js';
import type { CreateRagMetricDto, QueryRagMetricsDto } from '../dto/index.js';
import { RagRequestMetricEntity } from '../entities/index.js';
import { RagMetricMapper } from '../mappers/index.js';

function toNonNegativeInt(value: unknown): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.round(num);
}

function toNonNegativeFloat(value: unknown): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.round(num * 1e8) / 1e8;
}

function readStageTimings(parameters: Record<string, unknown> | null | undefined): Record<string, number> {
  if (!parameters || typeof parameters !== 'object') return {};
  const raw = parameters.stageTimingsMs;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, number> = {};
  for (const [key, val] of Object.entries(raw)) {
    const n = Number(val);
    if (Number.isFinite(n) && n >= 0) {
      out[key] = n;
    }
  }
  return out;
}

function normalizeMetricStatus(raw: unknown): RagMetricStatus {
  switch (raw) {
    case 'fallback':
      return 'fallback';
    case 'timeout':
      return 'timeout';
    case 'error':
      return 'error';
    default:
      return 'success';
  }
}

export function extractErrorTelemetry(error: unknown): { errorCode: string; status: 'timeout' | 'error' } {
  if (error instanceof RagContractError) {
    return {
      errorCode: error.errorCode,
      status: error.errorCode === 'RAG_TIMEOUT' ? 'timeout' : 'error',
    };
  }
  if (error instanceof Error) {
    if (error.name === 'AbortError' || error.name === 'TimeoutError') {
      return { errorCode: 'RAG_TIMEOUT', status: 'timeout' };
    }
    const maybeCode = (error as { code?: unknown }).code;
    if (typeof maybeCode === 'string' && maybeCode.trim().length > 0) {
      const code = maybeCode.trim().slice(0, 64);
      return { errorCode: code, status: code === 'RAG_TIMEOUT' ? 'timeout' : 'error' };
    }
  }
  return { errorCode: 'RAG_INTERNAL_ERROR', status: 'error' };
}

export interface ExtractedRagMetricData {
  modelUsed: string;
  latencyTotalMs: number;
  retrievalMs: number;
  rerankMs: number;
  generationMs: number;
  tokensIn: number;
  tokensOut: number;
  cost: number;
  chunksRetrieved: number;
  chunksUsed: number;
  citationsValid: number;
  citationsInvalid: number;
  insufficientEvidence: boolean;
  status: RagMetricStatus;
  errorCode: string | null;
}

export function extractMetricsFromRagAnswer(params: {
  answer: RagAnswerResponse;
  fallbackLatencyMs?: number;
  pricing?: RagPricingConfig | null;
  errorCode?: string | null;
}): ExtractedRagMetricData {
  const { answer } = params;
  const metrics = answer.metrics ?? null;
  const stages = readStageTimings(answer.parameters);
  const modelUsed = (metrics?.modelUsed || answer.modelUsed || 'default').trim().slice(0, 128) || 'default';

  const stageRetrievalMs =
    (stages.receive ?? 0) +
    (stages.rewrite ?? 0) +
    (stages.embed ?? 0) +
    (stages.dense ?? 0) +
    (stages.sparse ?? 0) +
    (stages.fusion ?? 0) +
    (stages.retrieval ?? 0);
  const stageRerankMs = stages.rerank ?? 0;
  const stageGenerationMs = (stages.assemble ?? 0) + (stages.generate ?? stages.generation ?? 0) + (stages.verify ?? 0);

  const retrievalMs = toNonNegativeInt(metrics ? metrics.retrievalMs : stageRetrievalMs);
  const rerankMs = toNonNegativeInt(metrics ? metrics.rerankMs : stageRerankMs);
  const generationMs = toNonNegativeInt(metrics ? metrics.generationMs : stageGenerationMs);
  const computedStageTotal = retrievalMs + rerankMs + generationMs;
  const latencyTotalMs = toNonNegativeInt(
    metrics?.latencyTotalMs ??
      (params.fallbackLatencyMs && params.fallbackLatencyMs > 0 ? params.fallbackLatencyMs : computedStageTotal),
  );

  const tokensIn = toNonNegativeInt(metrics?.tokensIn ?? 0);
  const tokensOut = toNonNegativeInt(metrics?.tokensOut ?? 0);
  const cost = computeRagCostFromUsage({
    modelUsed,
    tokensIn,
    tokensOut,
    reportedCost: metrics?.cost,
    pricing: params.pricing,
  });

  const chunksRetrieved = toNonNegativeInt(metrics?.chunksRetrieved ?? answer.retrievedPassages?.length ?? 0);
  const chunksUsed = toNonNegativeInt(metrics?.chunksUsed ?? answer.citations.length);
  const citationsValid = toNonNegativeInt(
    metrics?.citationsValid ?? (answer.notEnoughEvidence ? 0 : answer.citations.length),
  );
  const citationsInvalid = toNonNegativeInt(metrics?.citationsInvalid ?? 0);
  const insufficientEvidence = Boolean(metrics?.insufficientEvidence ?? answer.notEnoughEvidence);

  let status: RagMetricStatus;
  if (answer.status === 'failed') {
    status = 'error';
  } else if (
    answer.parameters?.fallbackUsed === true &&
    (!metrics?.status || normalizeMetricStatus(metrics.status) === 'success')
  ) {
    status = 'fallback';
  } else if (metrics?.status) {
    status = normalizeMetricStatus(metrics.status);
  } else {
    status = 'success';
  }

  const errorCode = (params.errorCode ?? metrics?.errorCode ?? null)?.trim() || null;
  return {
    modelUsed,
    latencyTotalMs,
    retrievalMs,
    rerankMs,
    generationMs,
    tokensIn,
    tokensOut,
    cost,
    chunksRetrieved,
    chunksUsed,
    citationsValid,
    citationsInvalid,
    insufficientEvidence,
    status,
    errorCode,
  };
}

@Injectable()
export class RagPerformanceService {
  private readonly logger = new Logger(RagPerformanceService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly configService?: ConfigService,
  ) {}

  private getPricingConfig(): RagPricingConfig {
    return this.configService?.get<RagConfig>('rag')?.pricing ?? getDefaultRagPricingConfig();
  }

  async findAllMetrics(query?: QueryRagMetricsDto, actor?: AuthenticatedUser): Promise<RagRequestMetricEntity[]> {
    if (actor && query?.schoolId) {
      assertSchoolAccess(actor, 'metrics:view', query.schoolId);
    }
    const scope = actor ? schoolsWithPermission(actor, 'metrics:view') : ('all' as const);
    if (scope !== 'all' && scope.length === 0) {
      return [];
    }

    const schoolFilter: Prisma.SpaceWhereInput | undefined =
      scope === 'all'
        ? query?.schoolId
          ? { schoolId: query.schoolId }
          : undefined
        : { schoolId: query?.schoolId ? query.schoolId : { in: scope } };

    const where: Prisma.RagRequestMetricWhereInput = {
      ...(query?.model?.trim() ? { modelUsed: query.model.trim() } : {}),
      ...(query?.status?.trim() ? { status: query.status.trim() } : {}),
      message: {
        deletedAt: null,
        conversation: {
          deletedAt: null,
          ...(schoolFilter ? { space: schoolFilter } : {}),
        },
      },
    };

    const limit = Math.min(200, Math.max(1, Math.trunc(query?.limit ?? 50)));
    const rows = await this.prisma.ragRequestMetric.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit,
    });

    return rows.map((row) => RagMetricMapper.toEntity(row));
  }

  async recordMetric(dto: CreateRagMetricDto): Promise<RagRequestMetricEntity> {
    const tokensIn = toNonNegativeInt(dto.tokensIn ?? 0);
    const tokensOut = toNonNegativeInt(dto.tokensOut ?? 0);
    const cost =
      dto.cost !== undefined
        ? toNonNegativeFloat(dto.cost)
        : computeRagCostFromUsage({
            modelUsed: dto.modelUsed,
            tokensIn,
            tokensOut,
            pricing: this.getPricingConfig(),
          });

    const data = {
      modelUsed: dto.modelUsed.trim() || 'default',
      latencyTotalMs: toNonNegativeInt(dto.latencyTotalMs),
      retrievalMs: toNonNegativeInt(dto.retrievalMs ?? 0),
      rerankMs: toNonNegativeInt(dto.rerankMs ?? 0),
      generationMs: toNonNegativeInt(dto.generationMs ?? 0),
      tokensIn,
      tokensOut,
      cost,
      chunksRetrieved: toNonNegativeInt(dto.chunksRetrieved ?? 0),
      chunksUsed: toNonNegativeInt(dto.chunksUsed ?? 0),
      citationsValid: toNonNegativeInt(dto.citationsValid ?? 0),
      citationsInvalid: toNonNegativeInt(dto.citationsInvalid ?? 0),
      insufficientEvidence: Boolean(dto.insufficientEvidence),
      status: normalizeMetricStatus(dto.status),
      errorCode: dto.errorCode?.trim() || null,
    };

    const row = await this.prisma.ragRequestMetric.upsert({
      where: { messageId: dto.messageId },
      create: {
        id: randomUUID(),
        messageId: dto.messageId,
        ...data,
      },
      update: data,
    });
    return RagMetricMapper.toEntity(row);
  }

  /** Persists real RAG timings, token counts, citation counts, and configured cost for a completed query (#264). */
  async recordFromRagAnswer(params: {
    messageId: string;
    answer: RagAnswerResponse;
    fallbackLatencyMs?: number;
    errorCode?: string | null;
  }): Promise<RagRequestMetricEntity> {
    const extracted = extractMetricsFromRagAnswer({
      answer: params.answer,
      fallbackLatencyMs: params.fallbackLatencyMs,
      pricing: this.getPricingConfig(),
      errorCode: params.errorCode,
    });

    const row = await this.prisma.ragRequestMetric.upsert({
      where: { messageId: params.messageId },
      create: {
        id: randomUUID(),
        messageId: params.messageId,
        ...extracted,
      },
      update: extracted,
    });

    emitStructuredStageLog(this.logger, {
      stage: 'rag_metric_record',
      durationMs: extracted.latencyTotalMs,
      result: extracted.status === 'error' || extracted.status === 'timeout' ? 'error' : 'ok',
      requestId: params.answer.requestId || getRequestId(),
      message: 'Persisted RAG request metric row',
      meta: {
        messageId: params.messageId,
        modelUsed: extracted.modelUsed,
        status: extracted.status,
        tokensIn: extracted.tokensIn,
        tokensOut: extracted.tokensOut,
        cost: extracted.cost,
        insufficientEvidence: extracted.insufficientEvidence,
        ...(extracted.errorCode ? { errorCode: extracted.errorCode } : {}),
      },
    });
    return RagMetricMapper.toEntity(row);
  }

  /** Persists a failed or timed-out RAG attempt with its canonical errorCode (#264). */
  async recordFailure(params: {
    messageId: string;
    error: unknown;
    latencyTotalMs: number;
    modelUsed?: string;
    requestId?: string | null;
  }): Promise<RagRequestMetricEntity> {
    const { errorCode, status } = extractErrorTelemetry(params.error);
    const latencyTotalMs = toNonNegativeInt(params.latencyTotalMs);
    const modelUsed = (params.modelUsed || 'default').trim().slice(0, 128) || 'default';

    const payload = {
      modelUsed,
      latencyTotalMs,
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
      insufficientEvidence: false,
      status,
      errorCode,
    };

    const row = await this.prisma.ragRequestMetric.upsert({
      where: { messageId: params.messageId },
      create: {
        id: randomUUID(),
        messageId: params.messageId,
        ...payload,
      },
      update: payload,
    });

    emitStructuredStageLog(this.logger, {
      stage: 'rag_metric_record',
      durationMs: latencyTotalMs,
      result: 'error',
      level: 'warn',
      requestId: params.requestId || getRequestId(),
      message: 'Persisted failed RAG request metric row',
      meta: {
        messageId: params.messageId,
        modelUsed,
        status,
        errorCode,
      },
    });
    return RagMetricMapper.toEntity(row);
  }
}
