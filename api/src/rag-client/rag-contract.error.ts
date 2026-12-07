import { HttpException, HttpStatus } from '@nestjs/common';
import { redactSensitiveText } from '../common/observability/index.js';
import {
  CONTRACT_ERROR_CODES,
  CONTRACT_ERROR_HTTP_STATUS,
  type ContractErrorCode,
  type ContractErrorDetail,
  type ContractErrorEnvelope,
} from './rag-client.types.js';

const KNOWN_ERROR_CODE_SET = new Set<string>(CONTRACT_ERROR_CODES);

const RETRYABLE_CONTRACT_CODES = new Set<ContractErrorCode>([
  'RAG_BUDGET_EXCEEDED',
  'RAG_MODEL_UNAVAILABLE',
  'RAG_TIMEOUT',
  'RAG_STORE_UNAVAILABLE',
  'RAG_INTERNAL_ERROR',
]);

/** Infrastructure/availability codes that count toward circuit-breaker opening (excludes client 4xx semantics). */
export const CIRCUIT_BREAKER_TRIP_CODES = new Set<ContractErrorCode>([
  'RAG_BUDGET_EXCEEDED',
  'RAG_MODEL_UNAVAILABLE',
  'RAG_TIMEOUT',
  'RAG_STORE_UNAVAILABLE',
  'RAG_INTERNAL_ERROR',
]);

export function normalizeContractErrorCode(raw: unknown, httpStatus: number): ContractErrorCode {
  if (typeof raw === 'string' && KNOWN_ERROR_CODE_SET.has(raw)) {
    return raw as ContractErrorCode;
  }
  switch (httpStatus) {
    case 400:
      return 'CONTRACT_VALIDATION_ERROR';
    case 401:
      return 'RAG_UNAUTHORIZED';
    case 403:
      return 'RAG_FORBIDDEN';
    case 404:
      return 'RAG_DOCUMENT_NOT_FOUND';
    case 429:
      return 'RAG_BUDGET_EXCEEDED';
    case 504:
      return 'RAG_TIMEOUT';
    case 502:
    case 503:
      return 'RAG_STORE_UNAVAILABLE';
    default:
      return 'RAG_INTERNAL_ERROR';
  }
}

export class RagContractError extends HttpException {
  readonly contractVersion: string;
  readonly errorCode: ContractErrorCode;
  readonly requestId: string | null;
  readonly retryable: boolean;
  readonly details: ContractErrorDetail[];

  constructor(options: {
    errorCode: ContractErrorCode;
    message: string;
    httpStatus?: number;
    requestId?: string | null;
    retryable?: boolean;
    details?: ContractErrorDetail[];
    contractVersion?: string;
    cause?: unknown;
  }) {
    const safeMessage = redactSensitiveText(options.message || 'RAG request failed').slice(0, 500);
    const resolvedStatus =
      options.httpStatus ?? CONTRACT_ERROR_HTTP_STATUS[options.errorCode] ?? HttpStatus.INTERNAL_SERVER_ERROR;
    const retryable = options.retryable ?? RETRYABLE_CONTRACT_CODES.has(options.errorCode);
    const contractVersion = options.contractVersion ?? '1.0';
    const requestId = options.requestId ?? null;
    const details = options.details ?? [];

    super(
      {
        contractVersion,
        errorCode: options.errorCode,
        error: options.errorCode,
        message: safeMessage,
        requestId,
        retryable,
        details,
      },
      resolvedStatus,
      options.cause ? { cause: options.cause } : undefined,
    );

    this.contractVersion = contractVersion;
    this.errorCode = options.errorCode;
    this.requestId = requestId;
    this.retryable = retryable;
    this.details = details;
  }
}

export function mapUpstreamErrorResponse(
  httpStatus: number,
  body: unknown,
  fallbackRequestId: string,
): RagContractError {
  if (typeof body === 'object' && body !== null) {
    const envelope = body as Partial<ContractErrorEnvelope> & { detail?: unknown };
    const errorCode = normalizeContractErrorCode(envelope.errorCode, httpStatus);
    const rawMsg =
      typeof envelope.message === 'string' && envelope.message.trim().length > 0
        ? envelope.message
        : typeof envelope.detail === 'string' && envelope.detail.trim().length > 0
          ? envelope.detail
          : `RAG service rejected request with HTTP ${httpStatus}`;

    return new RagContractError({
      contractVersion: typeof envelope.contractVersion === 'string' ? envelope.contractVersion : '1.0',
      errorCode,
      httpStatus: CONTRACT_ERROR_HTTP_STATUS[errorCode] ?? httpStatus,
      message: rawMsg,
      requestId: typeof envelope.requestId === 'string' ? envelope.requestId : fallbackRequestId,
      retryable:
        typeof envelope.retryable === 'boolean' ? envelope.retryable : RETRYABLE_CONTRACT_CODES.has(errorCode),
      details: Array.isArray(envelope.details) ? envelope.details : [],
    });
  }

  const errorCode = normalizeContractErrorCode(undefined, httpStatus);
  return new RagContractError({
    errorCode,
    httpStatus: CONTRACT_ERROR_HTTP_STATUS[errorCode] ?? httpStatus,
    message: `RAG service unavailable (HTTP ${httpStatus})`,
    requestId: fallbackRequestId,
  });
}

export function mapTransportErrorToRagError(
  err: unknown,
  requestId: string,
  operation: string,
): RagContractError {
  if (err instanceof RagContractError) {
    return err;
  }

  const isAbort =
    err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError');
  if (isAbort) {
    return new RagContractError({
      errorCode: 'RAG_TIMEOUT',
      httpStatus: HttpStatus.GATEWAY_TIMEOUT,
      message: `RAG ${operation} request timed out; please try again shortly.`,
      requestId,
      retryable: true,
      cause: err,
    });
  }

  const rawDetail = err instanceof Error ? err.message : String(err);
  return new RagContractError({
    errorCode: 'RAG_STORE_UNAVAILABLE',
    httpStatus: HttpStatus.SERVICE_UNAVAILABLE,
    message: `RAG service is temporarily unavailable during ${operation}: ${rawDetail}`,
    requestId,
    retryable: true,
    cause: err,
  });
}
