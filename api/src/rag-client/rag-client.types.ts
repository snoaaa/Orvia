import type { RagAccessRuleSnapshot, RagIngestAction, RagLanguageHint } from '../documents/outbox/document-outbox.types.js';

export type RagLanguage = RagLanguageHint;
export type RagMessageGenerationStatus = 'pending' | 'generating' | 'done' | 'failed';
export type RagMetricStatus = 'success' | 'fallback' | 'timeout' | 'error';

export const CONTRACT_ERROR_CODES = [
  'CONTRACT_UNSUPPORTED_VERSION',
  'CONTRACT_VALIDATION_ERROR',
  'RAG_ACCESS_FILTER_REQUIRED',
  'RAG_UNAUTHORIZED',
  'RAG_FORBIDDEN',
  'RAG_SPACE_NOT_FOUND',
  'RAG_DOCUMENT_NOT_FOUND',
  'RAG_BUDGET_EXCEEDED',
  'RAG_MODEL_UNAVAILABLE',
  'RAG_TIMEOUT',
  'RAG_STORE_UNAVAILABLE',
  'RAG_INTERNAL_ERROR',
] as const;

export type ContractErrorCode = (typeof CONTRACT_ERROR_CODES)[number];

export const CONTRACT_ERROR_HTTP_STATUS: Record<ContractErrorCode, number> = {
  CONTRACT_UNSUPPORTED_VERSION: 400,
  CONTRACT_VALIDATION_ERROR: 400,
  RAG_ACCESS_FILTER_REQUIRED: 400,
  RAG_UNAUTHORIZED: 401,
  RAG_FORBIDDEN: 403,
  RAG_SPACE_NOT_FOUND: 404,
  RAG_DOCUMENT_NOT_FOUND: 404,
  RAG_BUDGET_EXCEEDED: 429,
  RAG_MODEL_UNAVAILABLE: 503,
  RAG_TIMEOUT: 504,
  RAG_STORE_UNAVAILABLE: 503,
  RAG_INTERNAL_ERROR: 500,
};

export interface ContractErrorDetail {
  field?: string | null;
  code: string;
  reason: string;
}

export interface ContractErrorEnvelope {
  contractVersion: string;
  errorCode: ContractErrorCode;
  message: string;
  requestId?: string | null;
  retryable?: boolean;
  details?: ContractErrorDetail[];
}

export interface RagAccessFilter {
  userId: string;
  schoolIds: string[];
  roleNames: string[];
  roleIds?: string[];
  groupIds: string[];
  /** Schools whose documents the caller manages: every published one, whoever it is shared with (#281). */
  managedSchoolIds?: string[];
  allowAllSchools: boolean;
}

export interface RagConversationTurn {
  role: 'user' | 'assistant';
  content: string;
}

export interface RagQueryRequest {
  contractVersion?: string;
  requestId?: string | null;
  conversationId: string;
  messageId: string;
  question: string;
  spaceIds: string[];
  language: RagLanguage;
  accessFilter: RagAccessFilter;
  recentTurns?: RagConversationTurn[];
  rollingSummary?: string | null;
  preferredDocumentIds?: string[];
  expandQuery?: boolean | null;
  trace?: boolean;
  stream?: boolean;
}

export type RagCitationUnavailableReason = 'reindexing' | 'removed';

export interface RagCitationZone {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface RagMessageCitation {
  id: string;
  marker: number;
  documentId: string;
  versionId: string;
  documentName: string;
  versionNumber: number;
  pageOrImageId: string;
  excerpt: string;
  zone?: RagCitationZone | null;
  available: boolean;
  unavailableReason?: RagCitationUnavailableReason | null;
}

export interface RagRetrievedPassageRecord {
  chunkId: string;
  score: number;
  documentId?: string | null;
  versionId?: string | null;
  pageOrImageId?: string | null;
}

export interface RagRequestMetricsPayload {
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
  errorCode?: string | null;
}

export interface RagTracePayload {
  configVersion?: string | null;
  collection?: string | null;
  retrievedChunkIds: string[];
  rerankedChunkIds: string[];
  finalContextTokens?: number | null;
  stageTimingsMs: Record<string, number>;
}

export interface RagAnswerResponse {
  contractVersion: string;
  requestId?: string | null;
  id: string;
  conversationId: string;
  role: 'assistant';
  content: string;
  modelUsed: string;
  parameters?: Record<string, unknown> | null;
  status: RagMessageGenerationStatus;
  notEnoughEvidence: boolean;
  citations: RagMessageCitation[];
  retrievedPassages?: RagRetrievedPassageRecord[];
  metrics?: RagRequestMetricsPayload | null;
  trace?: RagTracePayload | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * What the RAG service streams for one answer (#257, #258): the text as it is generated, then the verified answer.
 * `final.answer.content` is the text to keep; `replacedText` says it differs from the streamed deltas.
 */
export type RagStreamEvent =
  | { type: 'delta'; index: number; delta: string }
  | { type: 'final'; answer: RagAnswerResponse; replacedText: boolean };

export interface RagQueryStreamOptions {
  /** Aborting stops the upstream stream; no further event is produced. */
  signal?: AbortSignal;
}

/** Limits of `RagSearchRequest` in the shared contract (#280, #281). */
export const SEARCH_MAX_HITS = 50;
export const SEARCH_MAX_DOCUMENTS = 1000;

export interface RagSearchRequest {
  contractVersion?: string;
  requestId?: string | null;
  query: string;
  accessFilter: RagAccessFilter;
  spaceIds?: string[];
  documentIds?: string[];
  languages?: RagLanguage[];
  language?: RagLanguage;
  topK?: number;
  expandQuery?: boolean | null;
  rerank?: boolean;
}

/** The fields of a search hit the API uses; the RAG service sends more (`RagSearchHit` in the contract). */
export interface RagSearchHit {
  chunkId: string;
  documentId: string;
  versionId: string;
  documentName: string;
  versionNumber: number;
  schoolId: string;
  spaceId: string;
  language: RagLanguage | 'other';
  pageNumber: number;
  pageOrImageId: string;
  sectionTitle?: string | null;
  zone?: RagCitationZone | null;
  excerpt: string;
  score: number;
}

export interface RagSearchResponse {
  contractVersion: string;
  requestId: string;
  hits: RagSearchHit[];
  totalHits: number;
  latencyMs: number;
  createdAt: string;
}

export interface RagIngestRequestPayload {
  contractVersion?: string;
  requestId?: string | null;
  action: RagIngestAction;
  idempotencyKey: string;
  schoolId: string;
  spaceId: string;
  documentId: string;
  versionId: string;
  versionNo: number;
  storageKey: string;
  mimeType: string;
  checksum: string;
  languageHint?: RagLanguage | null;
  accessRules: RagAccessRuleSnapshot[];
}

export interface RagIngestAcceptedResponse {
  contractVersion: string;
  requestId?: string | null;
  jobId: string;
  documentId: string;
  versionId: string;
  status: 'pending';
  deduplicated: boolean;
  acceptedAt: string;
}

export interface RagIngestionJobStatus {
  contractVersion: string;
  requestId?: string | null;
  jobId: string;
  idempotencyKey: string;
  action: RagIngestAction;
  documentId: string;
  versionId: string;
  schoolId: string;
  spaceId: string;
  collectionId: string;
  status: string;
  attemptCount: number;
  maxAttempts: number;
  pageCount: number;
  chunkCount: number;
  stageTimingsMs: Record<string, number>;
  workerId?: string | null;
  errorCode?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RagHealthResponse {
  status: 'ok';
  service: string;
  version: string;
  environment: string;
  api_prefix: string;
  contract_version: string;
  request_id?: string | null;
}

export interface RagCacheNamespaceMetrics {
  namespace: string;
  hits: number;
  misses: number;
  requests: number;
  hit_rate: number;
  writes: number;
  errors: number;
  evictions: number;
}

export interface RagServiceMetricsResponse {
  service: string;
  version: string;
  environment: string;
  contract_version: string;
  request_id?: string | null;
  cache_enabled: boolean;
  caches: Record<string, RagCacheNamespaceMetrics>;
}

export type RagReindexScope = 'version' | 'document' | 'space' | 'collection';
export type RagReindexBuildMode = 'in_place' | 'blue_green';
export type RagReindexStatus =
  | 'queued'
  | 'running'
  | 'ready_to_cutover'
  | 'cutting_over'
  | 'completed'
  | 'failed'
  | 'canceled';

export interface RagReindexItemPayload {
  documentId: string;
  versionId: string;
  versionNo: number;
  schoolId: string;
  spaceId: string;
  storageKey: string;
  mimeType: string;
  checksum: string;
  languageHint?: RagLanguage | null;
  accessRules: RagAccessRuleSnapshot[];
}

export interface RagReindexRequestPayload {
  contractVersion?: string;
  requestId?: string | null;
  idempotencyKey: string;
  scope: RagReindexScope;
  buildMode?: RagReindexBuildMode | null;
  schoolId?: string | null;
  spaceId?: string | null;
  requestedByUserId: string;
  requestedByRole: string;
  targetCollectionName?: string | null;
  configVersion?: string | null;
  embeddingModel?: string | null;
  embeddingModelVersion?: string | null;
  embeddingDimension?: number | null;
  chunkSizeTokens?: number | null;
  chunkOverlapTokens?: number | null;
  promptVersion?: string | null;
  autoCutover?: boolean;
  deleteOldCollection?: boolean;
  items: RagReindexItemPayload[];
}

export interface RagReindexAcceptedResponse {
  contractVersion: string;
  requestId?: string | null;
  reindexId: string;
  scope: RagReindexScope;
  buildMode: RagReindexBuildMode;
  status: RagReindexStatus;
  schoolId?: string | null;
  spaceId?: string | null;
  sourceCollectionName: string;
  targetCollectionName: string;
  totalJobs: number;
  jobIds: string[];
  deduplicated: boolean;
  createdAt: string;
}

export interface RagReindexStatusResponse {
  contractVersion: string;
  requestId?: string | null;
  reindexId: string;
  scope: RagReindexScope;
  buildMode: RagReindexBuildMode;
  status: RagReindexStatus;
  schoolId?: string | null;
  spaceId?: string | null;
  sourceCollectionName: string;
  targetCollectionName: string;
  activeCollectionName: string;
  totalJobs: number;
  pendingJobs: number;
  runningJobs: number;
  completedJobs: number;
  failedJobs: number;
  canceledJobs: number;
  progressPercent: number;
  cutoverCompleted: boolean;
  oldCollectionDeleted: boolean;
  errorCode?: string | null;
  errorMessage?: string | null;
  createdAt: string;
  updatedAt: string;
  cutoverAt?: string | null;
  finishedAt?: string | null;
}
