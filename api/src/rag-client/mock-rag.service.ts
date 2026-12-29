import { Injectable, Optional } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { getRequestId, sanitizeRequestId } from '../common/observability/index.js';
import { PrismaService } from '../database/prisma.service.js';
import { ACTIVE_SPACE } from '../documents/utils/active-space.util.js';
import { AVAILABLE_STATUS } from '../documents/utils/document-filters.util.js';
import { GUEST_ROLE } from '../documents/utils/space-visibility.util.js';
import { RagContractError } from './rag-contract.error.js';
import type {
  ContractErrorCode,
  RagAnswerResponse,
  RagHealthResponse,
  RagIngestAcceptedResponse,
  RagIngestionJobStatus,
  RagIngestRequestPayload,
  RagAccessFilter,
  RagQueryRequest,
  RagQueryStreamOptions,
  RagReindexAcceptedResponse,
  RagReindexBuildMode,
  RagReindexRequestPayload,
  RagReindexStatusResponse,
  RagSearchHit,
  RagSearchRequest,
  RagSearchResponse,
  RagServiceMetricsResponse,
  RagStreamEvent,
} from './rag-client.types.js';
import {
  sanitizeEchoedQuestionText,
  SUPPORTED_CONTRACT_VERSION,
  validateRagAnswerResponse,
  validateRagIngestRequest,
  validateRagQueryRequest,
} from './rag-contract.validator.js';
import type { RagService } from './rag-service.interface.js';

export interface MockFaultSpec {
  errorCode: ContractErrorCode;
  message?: string;
  retryable?: boolean;
}

const INSUFFICIENT_EVIDENCE_PATTERNS = [
  /not enough evidence/i,
  /insufficient evidence/i,
  /impossible de repondre/i,
  /hors corpus/i,
  /unanswerable/i,
];

/** Pause between two mock deltas, so a local client sees the answer arrive in pieces. */
const MOCK_STREAM_DELTA_DELAY_MS = 15;

/**
 * Conversation memory metadata like the real service returns it (#251): from the second question of a
 * conversation (at least one earlier turn pair) the summary is refreshed and flagged `rollingSummaryUpdated: true`;
 * before that, the summary received (if any) is echoed with `rollingSummaryUpdated: false`.
 */
function mockMemoryParameters(request: RagQueryRequest): Record<string, unknown> {
  const sent = request.rollingSummary?.trim() || null;
  const turns = request.recentTurns?.length ?? 0;
  if (turns >= 2) {
    const questions = Math.floor(turns / 2) + 1;
    return { rollingSummary: `Mock rolling summary after ${questions} questions.`, rollingSummaryUpdated: true };
  }
  return { ...(sent ? { rollingSummary: sent } : {}), rollingSummaryUpdated: false };
}

/**
 * Deterministic in-memory mock implementing `RagService` for local development without a live Python RAG process (#120, #217, #218).
 */
@Injectable()
export class MockRagService implements RagService {
  readonly providerName = 'mock' as const;
  private readonly jobs = new Map<string, RagIngestionJobStatus>();
  private readonly reindexRuns = new Map<
    string,
    { idempotencyKey: string; accepted: RagReindexAcceptedResponse; status: RagReindexStatusResponse }
  >();
  private nextFault: MockFaultSpec | null = null;

  constructor(@Optional() private readonly prisma?: PrismaService) {}

  private buildRefusalResponse(request: RagQueryRequest, requestId: string, now: string): RagAnswerResponse {
    const refusalText =
      request.language === 'en'
        ? 'I do not have enough verified evidence in your authorized documents to answer this question.'
        : 'Je ne dispose pas de suffisamment d’éléments vérifiés dans les documents autorisés pour répondre à cette question.';

    const refusalResponse: RagAnswerResponse = {
      contractVersion: SUPPORTED_CONTRACT_VERSION,
      requestId,
      id: request.messageId.toLowerCase(),
      conversationId: request.conversationId.toLowerCase(),
      role: 'assistant',
      content: refusalText,
      modelUsed: 'mock-rag-v1',
      status: 'done',
      notEnoughEvidence: true,
      citations: [],
      metrics: {
        modelUsed: 'mock-rag-v1',
        latencyTotalMs: 4.5,
        retrievalMs: 2.0,
        rerankMs: 0.0,
        generationMs: 2.5,
        tokensIn: 32,
        tokensOut: 18,
        cost: 0,
        chunksRetrieved: 0,
        chunksUsed: 0,
        citationsValid: 0,
        citationsInvalid: 0,
        insufficientEvidence: true,
        status: 'success',
      },
      createdAt: now,
      updatedAt: now,
    };
    validateRagAnswerResponse(refusalResponse, requestId);
    return refusalResponse;
  }

  /** Same rules as the filter of the RAG index: documents published to the holder of `accessFilter`. */
  private publishedToWhere(accessFilter: RagAccessFilter): Prisma.DocumentWhereInput | null {
    if (accessFilter.allowAllSchools) return { access: { some: {} } };
    const schoolIds = [...new Set(accessFilter.schoolIds.map((id) => id.trim().toLowerCase()).filter(Boolean))];
    if (schoolIds.length === 0) return null;

    const roleNames = [...new Set(accessFilter.roleNames.map((r) => r.trim()).filter(Boolean))];
    const roleIds = [...new Set((accessFilter.roleIds ?? []).map((id) => id.trim().toLowerCase()).filter(Boolean))];
    const groupIds = [...new Set(accessFilter.groupIds.map((id) => id.trim().toLowerCase()).filter(Boolean))];
    const isGuestOnly =
      roleNames.length > 0 && roleNames.every((role) => role.toUpperCase() === GUEST_ROLE);

    const accessOr: Prisma.DocumentAccessWhereInput[] = [
      { targetType: 'user', userId: accessFilter.userId },
    ];
    if (!isGuestOnly) {
      accessOr.push({ targetType: 'school' });
    }
    if (roleIds.length > 0 || roleNames.length > 0) {
      accessOr.push({
        targetType: 'role',
        OR: [
          ...(roleIds.length > 0 ? [{ roleId: { in: roleIds } }] : []),
          ...(roleNames.length > 0 ? [{ role: { name: { in: roleNames } } }] : []),
        ],
      });
    }
    if (groupIds.length > 0) {
      accessOr.push({
        targetType: { in: ['class', 'group'] },
        groupId: { in: groupIds },
        group: { deletedAt: null },
      });
    }
    const shared: Prisma.DocumentWhereInput = { access: { some: { schoolId: { in: schoolIds }, OR: accessOr } } };
    const managed = accessFilter.managedSchoolIds ?? [];
    return managed.length > 0
      ? { OR: [shared, { space: { schoolId: { in: managed } }, access: { some: {} } }] }
      : shared;
  }

  /**
   * Resolves a real, published, available document inside `request.spaceIds` that matches the caller's
   * server-computed `accessFilter` (#120). Returns null when no accessible document exists in DB.
   */
  private async findAccessibleCitationTarget(
    request: RagQueryRequest,
  ): Promise<{ documentId: string; versionId: string; documentName: string; versionNumber: number } | null> {
    if (!this.prisma || typeof this.prisma.document?.findMany !== 'function') {
      return null;
    }

    const spaceIds = [...new Set(request.spaceIds.map((id) => id.trim().toLowerCase()).filter(Boolean))];
    if (spaceIds.length === 0) return null;

    const published = this.publishedToWhere(request.accessFilter);
    if (!published) return null;

    const candidates = await this.prisma.document.findMany({
      where: {
        deletedAt: null,
        space: { ...ACTIVE_SPACE, school: { status: 'active' } },
        spaceId: { in: spaceIds },
        versions: { some: { status: AVAILABLE_STATUS } },
        ...published,
      },
      select: {
        id: true,
        title: true,
        versions: {
          where: { status: AVAILABLE_STATUS },
          orderBy: { versionNo: 'desc' },
          take: 1,
          select: { id: true, versionNo: true },
        },
      },
      orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
      take: 25,
    });

    const preferredIds = (request.preferredDocumentIds ?? []).map((id) => id.trim().toLowerCase());
    const preferredMatch = preferredIds
      .map((prefId) => candidates.find((doc) => doc.id.toLowerCase() === prefId && doc.versions.length > 0))
      .find((doc) => doc !== undefined);
    const chosen = preferredMatch ?? candidates.find((doc) => doc.versions.length > 0);
    if (!chosen || chosen.versions.length === 0) {
      return null;
    }

    const version = chosen.versions[0];
    return {
      documentId: chosen.id.toLowerCase(),
      versionId: version.id.toLowerCase(),
      documentName: chosen.title,
      versionNumber: version.versionNo,
    };
  }

  /**
   * Inject a one-shot simulated provider failure for contract/resilience tests (no-op in production).
   */
  setNextFault(fault: MockFaultSpec | null): void {
    if (process.env.NODE_ENV === 'production') {
      this.nextFault = null;
      return;
    }
    this.nextFault = fault;
  }

  private consumeFaultIfArmed(requestId: string): void {
    if (!this.nextFault) return;
    const fault = this.nextFault;
    this.nextFault = null;
    throw new RagContractError({
      errorCode: fault.errorCode,
      message: fault.message ?? `Simulated mock RAG provider failure (${fault.errorCode})`,
      requestId,
      retryable: fault.retryable,
    });
  }

  async query(request: RagQueryRequest): Promise<RagAnswerResponse> {
    const requestId = sanitizeRequestId(request?.requestId ?? getRequestId());
    this.consumeFaultIfArmed(requestId);
    validateRagQueryRequest(request, requestId);

    const now = new Date().toISOString();
    const shouldRefuse =
      request.spaceIds.length === 0 || INSUFFICIENT_EVIDENCE_PATTERNS.some((re) => re.test(request.question));

    if (shouldRefuse) {
      return this.buildRefusalResponse(request, requestId, now);
    }

    const hasPrisma = Boolean(this.prisma && typeof this.prisma.document?.findMany === 'function');
    const dbTarget = hasPrisma ? await this.findAccessibleCitationTarget(request) : null;
    if (hasPrisma && !dbTarget) {
      return this.buildRefusalResponse(request, requestId, now);
    }

    const docId =
      dbTarget?.documentId ??
      (request.preferredDocumentIds?.[0] ?? '00000000-0000-4000-8000-000000000101').toLowerCase();
    const versionId = dbTarget?.versionId ?? '00000000-0000-4000-8000-000000000201';
    const documentName =
      dbTarget?.documentName ?? (request.language === 'en' ? 'Sample_Handbook.pdf' : 'Reglement_Scolaire.pdf');
    const versionNumber = dbTarget?.versionNumber ?? 1;
    const safeQuestionSnippet = sanitizeEchoedQuestionText(request.question.trim());
    const excerpt =
      request.language === 'en'
        ? 'Mock passage grounded in authorized school documents for development verification.'
        : 'Extrait simulé issu des documents scolaires autorisés pour la vérification locale.';
    const content =
      request.language === 'en'
        ? `Based on your authorized documents [1], here is a mock grounded response for: "${safeQuestionSnippet}".`
        : `D’après vos documents autorisés [1], voici une réponse simulée pour : « ${safeQuestionSnippet} ».`;

    const groundedResponse: RagAnswerResponse = {
      contractVersion: SUPPORTED_CONTRACT_VERSION,
      requestId,
      id: request.messageId.toLowerCase(),
      conversationId: request.conversationId.toLowerCase(),
      role: 'assistant',
      content,
      modelUsed: 'mock-rag-v1',
      status: 'done',
      notEnoughEvidence: false,
      citations: [
        {
          id: randomUUID(),
          marker: 1,
          documentId: docId,
          versionId,
          documentName,
          versionNumber,
          pageOrImageId: 'page-1',
          excerpt,
          zone: { x: 0.08, y: 0.14, width: 0.84, height: 0.12 },
          available: true,
        },
      ],
      metrics: {
        modelUsed: 'mock-rag-v1',
        latencyTotalMs: 12.0,
        retrievalMs: 5.0,
        rerankMs: 2.0,
        generationMs: 5.0,
        tokensIn: 64,
        tokensOut: 40,
        cost: 0,
        chunksRetrieved: 3,
        chunksUsed: 1,
        citationsValid: 1,
        citationsInvalid: 0,
        insufficientEvidence: false,
        status: 'success',
      },
      parameters: mockMemoryParameters(request),
      createdAt: now,
      updatedAt: now,
    };
    validateRagAnswerResponse(groundedResponse, requestId);
    return groundedResponse;
  }

  /**
   * Streams the same answer `query` returns: the text in a few word-sized deltas, then the `final` event (#258).
   * Faults armed for the request and the refusals of `query` apply unchanged; they throw before any delta.
   */
  async *queryStream(request: RagQueryRequest, options: RagQueryStreamOptions = {}): AsyncGenerator<RagStreamEvent, void, void> {
    const answer = await this.query(request);
    const pieces = answer.content.match(/\S+\s*|\s+/g) ?? [answer.content];
    for (const [index, delta] of pieces.entries()) {
      if (options.signal?.aborted) {
        throw options.signal.reason instanceof Error ? options.signal.reason : new DOMException('Aborted', 'AbortError');
      }
      yield { type: 'delta', index, delta };
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, MOCK_STREAM_DELTA_DELAY_MS);
        timer.unref?.();
      });
    }
    if (options.signal?.aborted) {
      throw options.signal.reason instanceof Error ? options.signal.reason : new DOMException('Aborted', 'AbortError');
    }
    yield { type: 'final', answer, replacedText: false };
  }

  /**
   * Searches the titles and tags, the only text the API stores: a document is found when it holds one of the words,
   * the ones holding the most words first (#281).
   */
  async search(request: RagSearchRequest): Promise<RagSearchResponse> {
    const requestId = sanitizeRequestId(request.requestId ?? getRequestId());
    this.consumeFaultIfArmed(requestId);

    const rawWords = request.query.toLowerCase().split(/\s+/).filter(Boolean);
    const longWords = rawWords.filter((word) => word.length > 2);
    const words = longWords.length > 0 ? longWords : rawWords.filter((word) => word.length >= 2);
    const published = this.publishedToWhere(request.accessFilter);
    const documents =
      words.length > 0 && published && typeof this.prisma?.document?.findMany === 'function'
        ? await this.prisma.document.findMany({
            where: {
              AND: [
                {
                  deletedAt: null,
                  space: {
                    ...ACTIVE_SPACE,
                    school: { status: 'active' },
                    ...(request.spaceIds?.length ? { id: { in: request.spaceIds } } : {}),
                    ...(request.languages?.length ? { language: { in: request.languages } } : {}),
                  },
                  ...(request.documentIds?.length ? { id: { in: request.documentIds } } : {}),
                  versions: { some: { status: AVAILABLE_STATUS } },
                },
                published,
                { OR: words.flatMap((word) => [{ title: { contains: word } }, { tags: { contains: word } }]) },
              ],
            },
            select: {
              id: true,
              title: true,
              tags: true,
              space: { select: { id: true, schoolId: true, language: true } },
              versions: {
                where: { status: AVAILABLE_STATUS },
                orderBy: { versionNo: 'desc' },
                take: 1,
                select: { id: true, versionNo: true },
              },
            },
            orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
            take: 200,
          })
        : [];

    const hits = documents
      .map((doc): RagSearchHit => {
        const text = `${doc.title} ${doc.tags}`.toLowerCase();
        const english = doc.space.language === 'en';
        return {
          chunkId: `mock-${doc.versions[0].id.toLowerCase()}-1`,
          documentId: doc.id.toLowerCase(),
          versionId: doc.versions[0].id.toLowerCase(),
          documentName: doc.title,
          versionNumber: doc.versions[0].versionNo,
          schoolId: doc.space.schoolId.toLowerCase(),
          spaceId: doc.space.id.toLowerCase(),
          language: english ? 'en' : 'fr',
          pageNumber: 1,
          pageOrImageId: 'page-1',
          sectionTitle: null,
          zone: { x: 0.08, y: 0.14, width: 0.84, height: 0.12 },
          excerpt: english ? `Mock passage of "${doc.title}".` : `Extrait simulé de « ${doc.title} ».`,
          score: words.filter((word) => text.includes(word)).length / words.length,
        };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, request.topK ?? 8);

    return {
      contractVersion: SUPPORTED_CONTRACT_VERSION,
      requestId,
      hits,
      totalHits: hits.length,
      latencyMs: 1,
      createdAt: new Date().toISOString(),
    };
  }

  async triggerIngest(request: RagIngestRequestPayload): Promise<RagIngestAcceptedResponse> {
    const requestId = sanitizeRequestId(request?.requestId ?? getRequestId());
    this.consumeFaultIfArmed(requestId);
    validateRagIngestRequest(request, requestId);
    const now = new Date().toISOString();
    const cleanedKey = request.idempotencyKey.trim();
    const existing = Array.from(this.jobs.values()).find((j) => j.idempotencyKey === cleanedKey);
    if (existing) {
      return {
        contractVersion: SUPPORTED_CONTRACT_VERSION,
        requestId,
        jobId: existing.jobId,
        documentId: existing.documentId,
        versionId: existing.versionId,
        status: 'pending',
        deduplicated: true,
        acceptedAt: existing.createdAt,
      };
    }

    const jobId = randomUUID();
    const docId = request.documentId.trim().toLowerCase();
    const versionId = request.versionId.trim().toLowerCase();
    const schoolId = request.schoolId.trim().toLowerCase();
    const spaceId = request.spaceId.trim().toLowerCase();

    this.jobs.set(jobId, {
      contractVersion: SUPPORTED_CONTRACT_VERSION,
      requestId,
      jobId,
      idempotencyKey: cleanedKey,
      action: request.action,
      documentId: docId,
      versionId,
      schoolId,
      spaceId,
      collectionId: 'mock-collection',
      status: 'pending',
      attemptCount: 0,
      maxAttempts: 3,
      pageCount: 0,
      chunkCount: 0,
      stageTimingsMs: {},
      createdAt: now,
      updatedAt: now,
    });

    return {
      contractVersion: SUPPORTED_CONTRACT_VERSION,
      requestId,
      jobId,
      documentId: docId,
      versionId,
      status: 'pending',
      deduplicated: false,
      acceptedAt: now,
    };
  }

  async getIngestJobStatus(jobId: string, requestId?: string): Promise<RagIngestionJobStatus> {
    const resolvedReqId = sanitizeRequestId(requestId ?? getRequestId());
    this.consumeFaultIfArmed(resolvedReqId);
    const cleanedId = jobId.trim().replace(/^\/+/, '');
    if (!cleanedId || cleanedId.includes('/')) {
      throw new RagContractError({
        errorCode: 'CONTRACT_VALIDATION_ERROR',
        message: 'jobId must be a single path identifier',
        requestId: resolvedReqId,
        retryable: false,
      });
    }
    const job = this.jobs.get(cleanedId);
    if (!job) {
      throw new RagContractError({
        errorCode: 'RAG_DOCUMENT_NOT_FOUND',
        message: `Indexing job '${cleanedId}' not found`,
        requestId: resolvedReqId,
        retryable: false,
      });
    }
    return { ...job, requestId: resolvedReqId };
  }

  async triggerReindex(request: RagReindexRequestPayload): Promise<RagReindexAcceptedResponse> {
    const requestId = sanitizeRequestId(request?.requestId ?? getRequestId());
    this.consumeFaultIfArmed(requestId);

    const role = request.requestedByRole?.trim().toUpperCase();
    if (role !== 'PLATFORM_ADMIN' && role !== 'SCHOOL_ADMIN') {
      throw new RagContractError({
        errorCode: 'RAG_FORBIDDEN',
        message: 'Only PLATFORM_ADMIN or SCHOOL_ADMIN administrators can trigger reindexing.',
        requestId,
        retryable: false,
      });
    }
    if (role === 'SCHOOL_ADMIN' && !request.schoolId) {
      throw new RagContractError({
        errorCode: 'RAG_FORBIDDEN',
        message: 'SCHOOL_ADMIN reindex requests must specify schoolId.',
        requestId,
        retryable: false,
      });
    }

    const scopedKey = `${request.scope}:${request.idempotencyKey.trim()}`;
    const existing = Array.from(this.reindexRuns.values()).find((r) => r.idempotencyKey === scopedKey);
    if (existing) {
      return { ...existing.accepted, deduplicated: true, requestId };
    }

    const reindexId = randomUUID();
    const now = new Date().toISOString();
    const buildMode: RagReindexBuildMode =
      request.buildMode ?? (request.scope === 'collection' && !request.schoolId ? 'blue_green' : 'in_place');
    const sourceCollectionName = 'orvia_chunks_v1';
    const targetCollectionName =
      buildMode === 'blue_green'
        ? (request.targetCollectionName?.trim() || `orvia_chunks_v2_${reindexId.slice(0, 6)}`)
        : sourceCollectionName;
    const jobIds = request.items.map(() => randomUUID());

    const accepted: RagReindexAcceptedResponse = {
      contractVersion: SUPPORTED_CONTRACT_VERSION,
      requestId,
      reindexId,
      scope: request.scope,
      buildMode,
      status: 'completed',
      schoolId: request.schoolId ?? null,
      spaceId: request.spaceId ?? null,
      sourceCollectionName,
      targetCollectionName,
      totalJobs: jobIds.length,
      jobIds,
      deduplicated: false,
      createdAt: now,
    };
    const statusObj: RagReindexStatusResponse = {
      contractVersion: SUPPORTED_CONTRACT_VERSION,
      requestId,
      reindexId,
      scope: request.scope,
      buildMode,
      status: buildMode === 'blue_green' && request.autoCutover === false ? 'ready_to_cutover' : 'completed',
      schoolId: request.schoolId ?? null,
      spaceId: request.spaceId ?? null,
      sourceCollectionName,
      targetCollectionName,
      activeCollectionName:
        buildMode === 'blue_green' && request.autoCutover === false ? sourceCollectionName : targetCollectionName,
      totalJobs: jobIds.length,
      pendingJobs: 0,
      runningJobs: 0,
      completedJobs: jobIds.length,
      failedJobs: 0,
      canceledJobs: 0,
      progressPercent: 100,
      cutoverCompleted: buildMode === 'blue_green' && request.autoCutover !== false,
      oldCollectionDeleted:
        buildMode === 'blue_green' && request.autoCutover !== false && request.deleteOldCollection !== false,
      createdAt: now,
      updatedAt: now,
      cutoverAt: buildMode === 'blue_green' && request.autoCutover !== false ? now : null,
      finishedAt: buildMode === 'blue_green' && request.autoCutover === false ? null : now,
    };
    this.reindexRuns.set(reindexId, { idempotencyKey: scopedKey, accepted, status: statusObj });
    return accepted;
  }

  async getReindexStatus(reindexId: string, requestId?: string): Promise<RagReindexStatusResponse> {
    const resolvedReqId = sanitizeRequestId(requestId ?? getRequestId());
    this.consumeFaultIfArmed(resolvedReqId);
    const entry = this.reindexRuns.get(reindexId.trim());
    if (!entry) {
      throw new RagContractError({
        errorCode: 'RAG_DOCUMENT_NOT_FOUND',
        message: `Reindex run '${reindexId}' not found`,
        requestId: resolvedReqId,
        retryable: false,
      });
    }
    return { ...entry.status, requestId: resolvedReqId };
  }

  async cutoverReindex(reindexId: string, requestId?: string): Promise<RagReindexStatusResponse> {
    const resolvedReqId = sanitizeRequestId(requestId ?? getRequestId());
    const entry = this.reindexRuns.get(reindexId.trim());
    if (!entry) {
      throw new RagContractError({
        errorCode: 'RAG_DOCUMENT_NOT_FOUND',
        message: `Reindex run '${reindexId}' not found`,
        requestId: resolvedReqId,
        retryable: false,
      });
    }
    const now = new Date().toISOString();
    entry.status = {
      ...entry.status,
      status: 'completed',
      activeCollectionName: entry.status.targetCollectionName,
      cutoverCompleted: true,
      oldCollectionDeleted: true,
      cutoverAt: now,
      finishedAt: now,
      updatedAt: now,
      requestId: resolvedReqId,
    };
    return entry.status;
  }

  async cancelReindex(reindexId: string, requestId?: string): Promise<RagReindexStatusResponse> {
    const resolvedReqId = sanitizeRequestId(requestId ?? getRequestId());
    const entry = this.reindexRuns.get(reindexId.trim());
    if (!entry) {
      throw new RagContractError({
        errorCode: 'RAG_DOCUMENT_NOT_FOUND',
        message: `Reindex run '${reindexId}' not found`,
        requestId: resolvedReqId,
        retryable: false,
      });
    }
    const now = new Date().toISOString();
    entry.status = {
      ...entry.status,
      status: 'canceled',
      finishedAt: now,
      updatedAt: now,
      requestId: resolvedReqId,
    };
    return entry.status;
  }

  async checkHealth(requestId?: string): Promise<RagHealthResponse> {
    const resolvedReqId = sanitizeRequestId(requestId ?? getRequestId());
    this.consumeFaultIfArmed(resolvedReqId);
    return {
      status: 'ok',
      service: 'orvia-rag-mock',
      version: '1.0.0',
      environment: process.env.NODE_ENV ?? 'development',
      api_prefix: '/internal/v1',
      contract_version: SUPPORTED_CONTRACT_VERSION,
      request_id: resolvedReqId,
    };
  }

  async getMetrics(requestId?: string): Promise<RagServiceMetricsResponse> {
    const resolvedReqId = sanitizeRequestId(requestId ?? getRequestId());
    this.consumeFaultIfArmed(resolvedReqId);
    return {
      service: 'orvia-rag-mock',
      version: '1.0.0',
      environment: process.env.NODE_ENV ?? 'development',
      contract_version: SUPPORTED_CONTRACT_VERSION,
      request_id: resolvedReqId,
      cache_enabled: false,
      caches: {},
    };
  }
}
