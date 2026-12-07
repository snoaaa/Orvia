import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { getRequestId, sanitizeRequestId } from '../common/observability/index.js';
import { RagContractError } from './rag-contract.error.js';
import type {
  ContractErrorCode,
  RagAnswerResponse,
  RagHealthResponse,
  RagIngestAcceptedResponse,
  RagIngestionJobStatus,
  RagIngestRequestPayload,
  RagQueryRequest,
  RagReindexAcceptedResponse,
  RagReindexBuildMode,
  RagReindexRequestPayload,
  RagReindexStatusResponse,
  RagServiceMetricsResponse,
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

    const docId = (request.preferredDocumentIds?.[0] ?? '00000000-0000-4000-8000-000000000101').toLowerCase();
    const versionId = '00000000-0000-4000-8000-000000000201';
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
          documentName: request.language === 'en' ? 'Sample_Handbook.pdf' : 'Reglement_Scolaire.pdf',
          versionNumber: 1,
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
      createdAt: now,
      updatedAt: now,
    };
    validateRagAnswerResponse(groundedResponse, requestId);
    return groundedResponse;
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
