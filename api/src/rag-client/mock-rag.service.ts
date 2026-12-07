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
