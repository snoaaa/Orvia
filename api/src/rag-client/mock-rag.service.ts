import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { getRequestId, sanitizeRequestId } from '../common/observability/index.js';
import { RagContractError } from './rag-contract.error.js';
import type {
  RagAnswerResponse,
  RagHealthResponse,
  RagIngestAcceptedResponse,
  RagIngestionJobStatus,
  RagIngestRequestPayload,
  RagQueryRequest,
  RagServiceMetricsResponse,
} from './rag-client.types.js';
import type { RagService } from './rag-service.interface.js';

const INSUFFICIENT_EVIDENCE_PATTERNS = [
  /not enough evidence/i,
  /insufficient evidence/i,
  /impossible de repondre/i,
  /hors corpus/i,
  /unanswerable/i,
];

function hasAccessScope(request: RagQueryRequest): boolean {
  const f = request.accessFilter;
  if (!f || !f.userId?.trim()) return false;
  return Boolean(f.allowAllSchools || f.schoolIds.length > 0 || f.groupIds.length > 0 || f.roleNames.length > 0);
}

/**
 * Deterministic in-memory mock implementing `RagService` for local development without a live Python RAG process (#120, #217).
 */
@Injectable()
export class MockRagService implements RagService {
  readonly providerName = 'mock' as const;
  private readonly jobs = new Map<string, RagIngestionJobStatus>();

  async query(request: RagQueryRequest): Promise<RagAnswerResponse> {
    const requestId = sanitizeRequestId(request.requestId ?? getRequestId());
    const contractVersion = request.contractVersion ?? '1.0';
    if (contractVersion !== '1.0') {
      throw new RagContractError({
        errorCode: 'CONTRACT_UNSUPPORTED_VERSION',
        message: `Unsupported contractVersion '${contractVersion}' (expected 1.0)`,
        requestId,
        retryable: false,
      });
    }
    if (!hasAccessScope(request)) {
      throw new RagContractError({
        errorCode: 'RAG_ACCESS_FILTER_REQUIRED',
        message: 'accessFilter must include at least one permitted school, group, role, or allowAllSchools scope',
        requestId,
        retryable: false,
      });
    }
    if (!request.question.trim()) {
      throw new RagContractError({
        errorCode: 'CONTRACT_VALIDATION_ERROR',
        message: 'question cannot be blank',
        requestId,
        retryable: false,
      });
    }

    const now = new Date().toISOString();
    const shouldRefuse =
      request.spaceIds.length === 0 || INSUFFICIENT_EVIDENCE_PATTERNS.some((re) => re.test(request.question));

    if (shouldRefuse) {
      const refusalText =
        request.language === 'en'
          ? 'I do not have enough verified evidence in your authorized documents to answer this question.'
          : 'Je ne dispose pas de suffisamment d’éléments vérifiés dans les documents autorisés pour répondre à cette question.';

      return {
        contractVersion: '1.0',
        requestId,
        id: request.messageId,
        conversationId: request.conversationId,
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
    }

    const docId = request.preferredDocumentIds?.[0] ?? '00000000-0000-4000-8000-000000000101';
    const versionId = '00000000-0000-4000-8000-000000000201';
    const excerpt =
      request.language === 'en'
        ? 'Mock passage grounded in authorized school documents for development verification.'
        : 'Extrait simulé issu des documents scolaires autorisés pour la vérification locale.';
    const content =
      request.language === 'en'
        ? `Based on your authorized documents [1], here is a mock grounded response for: "${request.question.trim()}".`
        : `D’après vos documents autorisés [1], voici une réponse simulée pour : « ${request.question.trim()} ».`;

    return {
      contractVersion: '1.0',
      requestId,
      id: request.messageId,
      conversationId: request.conversationId,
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
  }

  async triggerIngest(request: RagIngestRequestPayload): Promise<RagIngestAcceptedResponse> {
    const requestId = sanitizeRequestId(request.requestId ?? getRequestId());
    const now = new Date().toISOString();
    const existing = Array.from(this.jobs.values()).find((j) => j.idempotencyKey === request.idempotencyKey);
    if (existing) {
      return {
        contractVersion: '1.0',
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
    this.jobs.set(jobId, {
      contractVersion: '1.0',
      requestId,
      jobId,
      idempotencyKey: request.idempotencyKey,
      action: request.action,
      documentId: request.documentId,
      versionId: request.versionId,
      schoolId: request.schoolId,
      spaceId: request.spaceId,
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
      contractVersion: '1.0',
      requestId,
      jobId,
      documentId: request.documentId,
      versionId: request.versionId,
      status: 'pending',
      deduplicated: false,
      acceptedAt: now,
    };
  }

  async getIngestJobStatus(jobId: string, requestId?: string): Promise<RagIngestionJobStatus> {
    const resolvedReqId = sanitizeRequestId(requestId ?? getRequestId());
    const job = this.jobs.get(jobId);
    if (!job) {
      throw new RagContractError({
        errorCode: 'RAG_DOCUMENT_NOT_FOUND',
        message: `Indexing job '${jobId}' not found`,
        requestId: resolvedReqId,
      });
    }
    return { ...job, requestId: resolvedReqId };
  }

  async checkHealth(requestId?: string): Promise<RagHealthResponse> {
    return {
      status: 'ok',
      service: 'orvia-rag-mock',
      version: '1.0.0',
      environment: process.env.NODE_ENV ?? 'development',
      api_prefix: '/internal/v1',
      contract_version: '1.0',
      request_id: sanitizeRequestId(requestId ?? getRequestId()),
    };
  }

  async getMetrics(requestId?: string): Promise<RagServiceMetricsResponse> {
    return {
      service: 'orvia-rag-mock',
      version: '1.0.0',
      environment: process.env.NODE_ENV ?? 'development',
      contract_version: '1.0',
      request_id: sanitizeRequestId(requestId ?? getRequestId()),
      cache_enabled: false,
      caches: {},
    };
  }
}
