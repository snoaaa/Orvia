import {
  QUESTION_MAX_LENGTH,
  QUESTION_MAX_SPACES,
} from '../conversations/dto/ask-question.dto.js';
import { CONTRACT_ERROR_HTTP_STATUS, type ContractErrorDetail, type RagAnswerResponse, type RagCitationZone, type RagIngestRequestPayload, type RagQueryRequest, type RagSearchResponse } from './rag-client.types.js';
import { RagContractError } from './rag-contract.error.js';

export const SUPPORTED_CONTRACT_VERSION = '1.0';
export const CONVERSATION_TURNS_MAX = 20;
export const ROLLING_SUMMARY_MAX_LENGTH = 4000;
export const ACCESS_RULES_MAX = 200;

const HYPHENATED_UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const SHA256_HEX_RE = /^[a-fA-F0-9]{64}$/;
const MIME_TYPE_RE = /^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/;
const CODE_FENCE_RE = /```[\s\S]*?```|`[^`\n]*`/g;
const MARKDOWN_LINK_RE = /\[[^\]]+\]\([^)]+\)/g;
const CITATION_GROUP_RE = /\[(\d+(?:\s*,\s*\d+)*)\]/g;
const ZONE_BOUNDS_EPSILON = 1e-9;

const VALID_ANSWER_STATUSES = new Set(['pending', 'generating', 'done', 'failed']);
const VALID_UNAVAILABLE_REASONS = new Set(['reindexing', 'removed']);
const VALID_INGEST_ACTIONS = new Set(['index', 'reindex', 'delete', 'update_access']);
const VALID_ACCESS_TARGET_TYPES = new Set(['school', 'role', 'class', 'group', 'user']);

function pushDetail(details: ContractErrorDetail[], field: string, code: string, reason: string): void {
  details.push({ field, code, reason });
}

function isCanonicalUuid(value: unknown): value is string {
  return typeof value === 'string' && HYPHENATED_UUID_RE.test(value.trim());
}

/**
 * Extract numeric inline citation markers (e.g. `[1]` or `[1, 2]`) outside code blocks and markdown links,
 * mirroring Python `rag/contracts/chat.py:_extract_inline_citation_markers`.
 */
export function extractInlineCitationMarkers(content: string): number[] {
  const stripped = content.replace(CODE_FENCE_RE, ' ').replace(MARKDOWN_LINK_RE, ' ');
  const markers = new Set<number>();
  for (const match of stripped.matchAll(CITATION_GROUP_RE)) {
    const group = match[1];
    if (!group) continue;
    for (const part of group.split(',')) {
      const cleaned = part.trim();
      if (/^\d+$/.test(cleaned)) {
        markers.add(Number.parseInt(cleaned, 10));
      }
    }
  }
  return [...markers].sort((a, b) => a - b);
}

/**
 * Strip inline numeric `[n]` sequences from echoed user text so mock responses never invent dangling citations.
 */
export function sanitizeEchoedQuestionText(text: string): string {
  return text.replace(CITATION_GROUP_RE, '($1)');
}

export function validateContractVersionOrThrow(
  rawVersion: unknown,
  requestId: string | null,
): string {
  const cleaned = typeof rawVersion === 'string' ? rawVersion.trim() : '';
  if (cleaned !== SUPPORTED_CONTRACT_VERSION) {
    const rawLabel = typeof rawVersion === 'string' ? rawVersion : JSON.stringify(rawVersion ?? '');
    throw new RagContractError({
      errorCode: 'CONTRACT_UNSUPPORTED_VERSION',
      httpStatus: CONTRACT_ERROR_HTTP_STATUS.CONTRACT_UNSUPPORTED_VERSION,
      message: `Unsupported contractVersion '${rawLabel}' (expected ${SUPPORTED_CONTRACT_VERSION})`,
      requestId,
      retryable: false,
      details: [
        {
          field: 'contractVersion',
          code: 'unsupported_contract_version',
          reason: `Expected contract version ${SUPPORTED_CONTRACT_VERSION}`,
        },
      ],
    });
  }
  return cleaned;
}

export function isValidCitationZone(zone: RagCitationZone): boolean {
  const { x, y, width, height } = zone;
  const nums = [x, y, width, height];
  if (!nums.every((n) => typeof n === 'number' && Number.isFinite(n))) {
    return false;
  }
  return (
    x >= 0 &&
    x <= 1 &&
    y >= 0 &&
    y <= 1 &&
    width > 0 &&
    width <= 1 &&
    height > 0 &&
    height <= 1 &&
    x + width <= 1 + ZONE_BOUNDS_EPSILON &&
    y + height <= 1 + ZONE_BOUNDS_EPSILON
  );
}

/**
 * Validate an outbound/mock `RagQueryRequest` against the shared contract rules and Orvia's security invariant.
 */
export function validateRagQueryRequest(request: RagQueryRequest, requestId: string | null): void {
  if (request.contractVersion !== undefined) {
    validateContractVersionOrThrow(request.contractVersion, requestId);
  }

  if (!request.accessFilter || typeof request.accessFilter !== 'object') {
    throw new RagContractError({
      errorCode: 'RAG_ACCESS_FILTER_REQUIRED',
      httpStatus: CONTRACT_ERROR_HTTP_STATUS.RAG_ACCESS_FILTER_REQUIRED,
      message: 'accessFilter is required for internal RAG queries',
      requestId,
      retryable: false,
      details: [{ field: 'accessFilter', code: 'missing', reason: 'accessFilter is required' }],
    });
  }

  const f = request.accessFilter;
  const details: ContractErrorDetail[] = [];

  if (!isCanonicalUuid(f.userId)) {
    pushDetail(details, 'accessFilter.userId', 'uuid_parsing', 'accessFilter.userId must be a valid UUID');
  }

  if (!Array.isArray(f.schoolIds) || !Array.isArray(f.roleNames) || !Array.isArray(f.groupIds)) {
    pushDetail(details, 'accessFilter', 'validation_error', 'accessFilter arrays must be present');
  } else {
    for (const [idx, sid] of f.schoolIds.entries()) {
      if (!isCanonicalUuid(sid)) {
        pushDetail(details, `accessFilter.schoolIds[${idx}]`, 'uuid_parsing', 'Expected valid school UUID');
      }
    }
    for (const [idx, gid] of f.groupIds.entries()) {
      if (!isCanonicalUuid(gid)) {
        pushDetail(details, `accessFilter.groupIds[${idx}]`, 'uuid_parsing', 'Expected valid group UUID');
      }
    }
    for (const [idx, role] of f.roleNames.entries()) {
      if (typeof role !== 'string' || !role.trim()) {
        pushDetail(details, `accessFilter.roleNames[${idx}]`, 'string_too_short', 'Role name cannot be empty');
      }
    }
    if (f.roleIds !== undefined) {
      if (!Array.isArray(f.roleIds)) {
        pushDetail(details, 'accessFilter.roleIds', 'validation_error', 'accessFilter.roleIds must be an array');
      } else {
        for (const [idx, rid] of f.roleIds.entries()) {
          if (!isCanonicalUuid(rid)) {
            pushDetail(details, `accessFilter.roleIds[${idx}]`, 'uuid_parsing', 'Expected valid role UUID');
          }
        }
      }
    }
  }

  const hasScope = Boolean(
    f.allowAllSchools ||
      (Array.isArray(f.schoolIds) && f.schoolIds.length > 0) ||
      (Array.isArray(f.groupIds) && f.groupIds.length > 0) ||
      (Array.isArray(f.roleNames) && f.roleNames.length > 0) ||
      (Array.isArray(f.roleIds) && f.roleIds.length > 0),
  );
  if (details.length === 0 && !hasScope) {
    throw new RagContractError({
      errorCode: 'RAG_ACCESS_FILTER_REQUIRED',
      httpStatus: CONTRACT_ERROR_HTTP_STATUS.RAG_ACCESS_FILTER_REQUIRED,
      message: 'accessFilter must include at least one permitted school, group, role, or allowAllSchools scope',
      requestId,
      retryable: false,
      details: [
        {
          field: 'accessFilter',
          code: 'empty_access_filter',
          reason: 'At least one school, group, role, or allowAllSchools scope is required',
        },
      ],
    });
  }

  if (!isCanonicalUuid(request.conversationId)) {
    pushDetail(details, 'conversationId', 'uuid_parsing', 'conversationId must be a valid UUID');
  }
  if (!isCanonicalUuid(request.messageId)) {
    pushDetail(details, 'messageId', 'uuid_parsing', 'messageId must be a valid UUID');
  }

  if (typeof request.question !== 'string' || !request.question.trim()) {
    pushDetail(details, 'question', 'string_too_short', 'question cannot be blank');
  } else if (request.question.trim().length > QUESTION_MAX_LENGTH) {
    pushDetail(
      details,
      'question',
      'string_too_long',
      `question cannot exceed ${QUESTION_MAX_LENGTH} characters`,
    );
  }

  if (!Array.isArray(request.spaceIds)) {
    pushDetail(details, 'spaceIds', 'list_type', 'spaceIds must be an array');
  } else {
    if (request.spaceIds.length > QUESTION_MAX_SPACES) {
      pushDetail(details, 'spaceIds', 'too_long', `spaceIds cannot exceed ${QUESTION_MAX_SPACES} entries`);
    }
    const seenSpaces = new Set<string>();
    for (const [idx, spaceId] of request.spaceIds.entries()) {
      if (!isCanonicalUuid(spaceId)) {
        pushDetail(details, `spaceIds[${idx}]`, 'uuid_parsing', 'Each spaceId must be a valid UUID');
        continue;
      }
      const lower = spaceId.trim().toLowerCase();
      if (seenSpaces.has(lower)) {
        pushDetail(details, 'spaceIds', 'value_error', 'spaceIds must not contain duplicate UUIDs');
        break;
      }
      seenSpaces.add(lower);
    }
  }

  if (request.language !== 'fr' && request.language !== 'en') {
    pushDetail(details, 'language', 'literal_error', "language must be 'fr' or 'en'");
  }

  if (request.recentTurns !== undefined) {
    if (!Array.isArray(request.recentTurns)) {
      pushDetail(details, 'recentTurns', 'list_type', 'recentTurns must be an array');
    } else {
      if (request.recentTurns.length > CONVERSATION_TURNS_MAX) {
        pushDetail(
          details,
          'recentTurns',
          'too_long',
          `recentTurns cannot exceed ${CONVERSATION_TURNS_MAX} entries`,
        );
      }
      for (const [idx, turn] of request.recentTurns.entries()) {
        if (!turn || (turn.role !== 'user' && turn.role !== 'assistant')) {
          pushDetail(details, `recentTurns[${idx}].role`, 'literal_error', "turn role must be 'user' or 'assistant'");
        }
        if (!turn || typeof turn.content !== 'string' || !turn.content.trim()) {
          pushDetail(details, `recentTurns[${idx}].content`, 'string_too_short', 'turn content cannot be blank');
        }
      }
    }
  }

  if (request.rollingSummary !== undefined && request.rollingSummary !== null) {
    if (typeof request.rollingSummary !== 'string' || !request.rollingSummary.trim()) {
      pushDetail(details, 'rollingSummary', 'string_too_short', 'rollingSummary cannot be blank when set');
    } else if (request.rollingSummary.trim().length > ROLLING_SUMMARY_MAX_LENGTH) {
      pushDetail(
        details,
        'rollingSummary',
        'string_too_long',
        `rollingSummary cannot exceed ${ROLLING_SUMMARY_MAX_LENGTH} characters`,
      );
    }
  }

  if (request.preferredDocumentIds !== undefined) {
    if (!Array.isArray(request.preferredDocumentIds) || request.preferredDocumentIds.length > 20) {
      pushDetail(details, 'preferredDocumentIds', 'too_long', 'preferredDocumentIds cannot exceed 20 items');
    } else {
      for (const [idx, docId] of request.preferredDocumentIds.entries()) {
        if (!isCanonicalUuid(docId)) {
          pushDetail(details, `preferredDocumentIds[${idx}]`, 'uuid_parsing', 'Expected valid document UUID');
        }
      }
    }
  }

  if (details.length > 0) {
    throw new RagContractError({
      errorCode: 'CONTRACT_VALIDATION_ERROR',
      httpStatus: CONTRACT_ERROR_HTTP_STATUS.CONTRACT_VALIDATION_ERROR,
      message: details[0]?.reason ?? 'Request payload violates the Orvia internal RAG contract',
      requestId,
      retryable: false,
      details,
    });
  }
}

export function validateRagIngestRequest(request: RagIngestRequestPayload, requestId: string | null): void {
  if (request.contractVersion !== undefined) {
    validateContractVersionOrThrow(request.contractVersion, requestId);
  }

  const details: ContractErrorDetail[] = [];
  if (!VALID_INGEST_ACTIONS.has(request.action)) {
    pushDetail(details, 'action', 'literal_error', 'Unsupported ingest action');
  }
  if (!request.idempotencyKey?.trim() || request.idempotencyKey.trim().length > 128) {
    pushDetail(details, 'idempotencyKey', 'string_too_short', 'idempotencyKey must be 1..128 chars');
  }
  if (!isCanonicalUuid(request.schoolId)) {
    pushDetail(details, 'schoolId', 'uuid_parsing', 'schoolId must be a valid UUID');
  }
  if (!isCanonicalUuid(request.spaceId)) {
    pushDetail(details, 'spaceId', 'uuid_parsing', 'spaceId must be a valid UUID');
  }
  if (!isCanonicalUuid(request.documentId)) {
    pushDetail(details, 'documentId', 'uuid_parsing', 'documentId must be a valid UUID');
  }
  if (!isCanonicalUuid(request.versionId)) {
    pushDetail(details, 'versionId', 'uuid_parsing', 'versionId must be a valid UUID');
  }
  if (!Number.isInteger(request.versionNo) || request.versionNo < 1) {
    pushDetail(details, 'versionNo', 'greater_than_equal', 'versionNo must be >= 1');
  }

  const key = request.storageKey?.trim() ?? '';
  if (!key || key.length > 512 || key.startsWith('/') || key.includes('\\') || key.split('/').includes('..')) {
    pushDetail(details, 'storageKey', 'value_error', 'storageKey must be a relative forward-slash key without ..');
  }

  const mime = request.mimeType?.trim() ?? '';
  if (!mime || mime.length > 255 || !MIME_TYPE_RE.test(mime)) {
    pushDetail(details, 'mimeType', 'string_pattern_mismatch', 'mimeType must be a valid MIME type');
  }

  const checksum = request.checksum?.trim() ?? '';
  if (!SHA256_HEX_RE.test(checksum)) {
    pushDetail(details, 'checksum', 'string_pattern_mismatch', 'checksum must be a 64-char SHA-256 hex digest');
  }

  if (request.languageHint !== undefined && request.languageHint !== null && request.languageHint !== 'fr' && request.languageHint !== 'en') {
    pushDetail(details, 'languageHint', 'literal_error', "languageHint must be 'fr' or 'en'");
  }

  if (!Array.isArray(request.accessRules) || request.accessRules.length > ACCESS_RULES_MAX) {
    pushDetail(details, 'accessRules', 'too_long', 'accessRules must contain at most 200 items');
  } else {
    for (const [idx, rule] of request.accessRules.entries()) {
      if (!rule || !VALID_ACCESS_TARGET_TYPES.has(rule.type) || !isCanonicalUuid(rule.targetId)) {
        pushDetail(details, `accessRules[${idx}]`, 'validation_error', 'Invalid access rule entry');
      }
    }
  }

  if (details.length > 0) {
    throw new RagContractError({
      errorCode: 'CONTRACT_VALIDATION_ERROR',
      httpStatus: CONTRACT_ERROR_HTTP_STATUS.CONTRACT_VALIDATION_ERROR,
      message: details[0]?.reason ?? 'Ingest payload violates contract',
      requestId,
      retryable: false,
      details,
    });
  }
}

/**
 * Validate every RAG answer returned across mock or HTTP boundaries (#218).
 * Throws `RAG_INTERNAL_ERROR` if any invariant breaks (dangling citation markers, evidence w/ citations, bad zone).
 */
export function validateRagAnswerResponse(answer: RagAnswerResponse, requestId: string | null): void {
  if (!answer || typeof answer !== 'object') {
    throw new RagContractError({
      errorCode: 'RAG_INTERNAL_ERROR',
      message: 'RAG returned an empty or non-object answer payload',
      requestId,
      retryable: false,
    });
  }
  if (answer.contractVersion !== SUPPORTED_CONTRACT_VERSION) {
    throw new RagContractError({
      errorCode: 'RAG_INTERNAL_ERROR',
      message: `RAG returned unsupported response contractVersion '${String(answer.contractVersion ?? '')}'`,
      requestId,
      retryable: false,
    });
  }
  if (!isCanonicalUuid(answer.id) || !isCanonicalUuid(answer.conversationId) || answer.role !== 'assistant') {
    throw new RagContractError({
      errorCode: 'RAG_INTERNAL_ERROR',
      message: 'RAG returned malformed answer identity fields',
      requestId,
      retryable: false,
    });
  }
  if (!VALID_ANSWER_STATUSES.has(answer.status)) {
    throw new RagContractError({
      errorCode: 'RAG_INTERNAL_ERROR',
      message: `RAG returned invalid status '${String(answer.status)}'`,
      requestId,
      retryable: false,
    });
  }
  if (typeof answer.content !== 'string' || (answer.status === 'done' && !answer.content.trim())) {
    throw new RagContractError({
      errorCode: 'RAG_INTERNAL_ERROR',
      message: 'Completed RAG answer (status=done) must contain non-empty content',
      requestId,
      retryable: false,
    });
  }

  const citations = Array.isArray(answer.citations) ? answer.citations : [];
  const inlineMarkers = extractInlineCitationMarkers(answer.content);

  if (answer.notEnoughEvidence) {
    if (citations.length > 0) {
      throw new RagContractError({
        errorCode: 'RAG_INTERNAL_ERROR',
        message: 'RAG returned citations alongside notEnoughEvidence=true',
        requestId,
        retryable: false,
      });
    }
    if (inlineMarkers.length > 0) {
      throw new RagContractError({
        errorCode: 'RAG_INTERNAL_ERROR',
        message: 'RAG returned inline citation markers alongside notEnoughEvidence=true',
        requestId,
        retryable: false,
      });
    }
    if (answer.metrics && !answer.metrics.insufficientEvidence) {
      throw new RagContractError({
        errorCode: 'RAG_INTERNAL_ERROR',
        message: 'RAG metrics.insufficientEvidence must be true when notEnoughEvidence=true',
        requestId,
        retryable: false,
      });
    }
    return;
  }

  const markers: number[] = [];
  for (const [idx, cit] of citations.entries()) {
    if (
      !cit ||
      !isCanonicalUuid(cit.id) ||
      !isCanonicalUuid(cit.documentId) ||
      !isCanonicalUuid(cit.versionId) ||
      !Number.isInteger(cit.marker) ||
      cit.marker < 1 ||
      !Number.isInteger(cit.versionNumber) ||
      cit.versionNumber < 1 ||
      !cit.documentName?.trim() ||
      !cit.pageOrImageId?.trim() ||
      !cit.excerpt?.trim()
    ) {
      throw new RagContractError({
        errorCode: 'RAG_INTERNAL_ERROR',
        message: `RAG returned malformed citation entry at index ${idx}`,
        requestId,
        retryable: false,
      });
    }
    if (cit.zone !== undefined && cit.zone !== null && !isValidCitationZone(cit.zone)) {
      throw new RagContractError({
        errorCode: 'RAG_INTERNAL_ERROR',
        message: `RAG returned invalid CitationZone bounds on citation marker ${cit.marker}`,
        requestId,
        retryable: false,
      });
    }
    if (
      cit.unavailableReason !== undefined &&
      cit.unavailableReason !== null &&
      !VALID_UNAVAILABLE_REASONS.has(cit.unavailableReason)
    ) {
      throw new RagContractError({
        errorCode: 'RAG_INTERNAL_ERROR',
        message: `RAG returned invalid unavailableReason on citation marker ${cit.marker}`,
        requestId,
        retryable: false,
      });
    }
    markers.push(cit.marker);
  }

  if (new Set(markers).size !== markers.length) {
    throw new RagContractError({
      errorCode: 'RAG_INTERNAL_ERROR',
      message: 'RAG returned duplicate citation markers',
      requestId,
      retryable: false,
    });
  }

  for (let i = 1; i < markers.length; i += 1) {
    if (markers[i] < markers[i - 1]) {
      throw new RagContractError({
        errorCode: 'RAG_INTERNAL_ERROR',
        message: 'RAG citations must be sorted ascending by marker',
        requestId,
        retryable: false,
      });
    }
  }

  if (answer.status === 'done' && inlineMarkers.length > 0) {
    const markerSet = new Set(markers);
    const missing = inlineMarkers.filter((m) => !markerSet.has(m));
    if (missing.length > 0) {
      throw new RagContractError({
        errorCode: 'RAG_INTERNAL_ERROR',
        message: `RAG answer references unknown citation marker(s): ${missing.join(', ')}`,
        requestId,
        retryable: false,
      });
    }
  }
}

/** Rejects a search response that would show or open the wrong thing (#281). */
export function validateRagSearchResponse(response: RagSearchResponse, requestId: string | null): void {
  const fail = (message: string): never => {
    throw new RagContractError({ errorCode: 'RAG_INTERNAL_ERROR', message, requestId, retryable: false });
  };
  if (!response || typeof response !== 'object' || !Array.isArray(response.hits)) {
    fail('RAG returned a search response without hits');
  }
  if (response.contractVersion !== SUPPORTED_CONTRACT_VERSION) {
    fail(`RAG returned unsupported response contractVersion '${String(response.contractVersion ?? '')}'`);
  }
  for (const [idx, hit] of response.hits.entries()) {
    if (
      !hit ||
      !isCanonicalUuid(hit.documentId) ||
      !isCanonicalUuid(hit.versionId) ||
      !Number.isInteger(hit.pageNumber) ||
      hit.pageNumber < 1 ||
      !hit.pageOrImageId?.trim() ||
      !hit.excerpt?.trim() ||
      (hit.zone && !isValidCitationZone(hit.zone))
    ) {
      fail(`RAG returned malformed search hit at index ${idx}`);
    }
  }
}
