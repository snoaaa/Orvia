import type { RagProviderMode } from '../config/rag.config.js';
import type {
  RagAnswerResponse,
  RagHealthResponse,
  RagIngestAcceptedResponse,
  RagIngestionJobStatus,
  RagIngestRequestPayload,
  RagQueryRequest,
  RagReindexAcceptedResponse,
  RagReindexRequestPayload,
  RagReindexStatusResponse,
  RagSearchRequest,
  RagSearchResponse,
  RagServiceMetricsResponse,
} from './rag-client.types.js';

export const RAG_SERVICE = Symbol('RAG_SERVICE');

/**
 * Shared backend <-> RAG boundary implemented by both `MockRagService` and `HttpRagClient` (#120, #217).
 * Callers depend strictly on this interface so toggling `RAG_PROVIDER=mock|real` requires zero chat edits.
 */
export interface RagService {
  readonly providerName: RagProviderMode;

  query(request: RagQueryRequest): Promise<RagAnswerResponse>;

  /** Ranked passages without a generated answer (#280, #281). */
  search(request: RagSearchRequest): Promise<RagSearchResponse>;

  triggerIngest(request: RagIngestRequestPayload): Promise<RagIngestAcceptedResponse>;

  getIngestJobStatus(jobId: string, requestId?: string): Promise<RagIngestionJobStatus>;

  triggerReindex(request: RagReindexRequestPayload): Promise<RagReindexAcceptedResponse>;

  getReindexStatus(reindexId: string, requestId?: string): Promise<RagReindexStatusResponse>;

  cutoverReindex(reindexId: string, requestId?: string): Promise<RagReindexStatusResponse>;

  cancelReindex(reindexId: string, requestId?: string): Promise<RagReindexStatusResponse>;

  checkHealth(requestId?: string): Promise<RagHealthResponse>;

  getMetrics(requestId?: string): Promise<RagServiceMetricsResponse>;
}
