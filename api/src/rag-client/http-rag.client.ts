import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  emitStructuredStageLog,
  getRequestId,
  sanitizeRequestId,
} from '../common/observability/index.js';
import type { RagConfig } from '../config/rag.config.js';
import { RagCircuitBreaker } from './circuit-breaker.js';
import {
  CIRCUIT_BREAKER_TRIP_CODES,
  mapTransportErrorToRagError,
  mapUpstreamErrorResponse,
  RagContractError,
} from './rag-contract.error.js';
import type {
  RagAnswerResponse,
  RagHealthResponse,
  RagIngestAcceptedResponse,
  RagIngestionJobStatus,
  RagIngestRequestPayload,
  RagQueryRequest,
  RagQueryStreamOptions,
  RagReindexAcceptedResponse,
  RagReindexRequestPayload,
  RagReindexStatusResponse,
  RagSearchRequest,
  RagSearchResponse,
  RagServiceMetricsResponse,
  RagStreamEvent,
} from './rag-client.types.js';
import { SseParser, type SseFrame } from './sse-parser.js';
import type { RagService } from './rag-service.interface.js';
import { validateRagAnswerResponse, validateRagSearchResponse } from './rag-contract.validator.js';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const RETRYABLE_HTTP_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

function parseRetryAfterMs(headerVal: string | null): number | null {
  if (!headerVal) return null;
  const trimmed = headerVal.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  const timestamp = Date.parse(trimmed);
  if (Number.isFinite(timestamp)) {
    return Math.max(0, timestamp - Date.now());
  }
  return null;
}

function computeBackoffMs(attempt: number, baseMs: number, maxMs: number, retryAfterHeader?: string | null): number {
  const retryAfterMs = parseRetryAfterMs(retryAfterHeader ?? null);
  const exponential = baseMs <= 0 ? 0 : Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
  // Bounded jitter [0.85x, 1.0x] bounded within maxMs; honor server Retry-After hint when present.
  const jittered = Math.round(exponential * (0.85 + Math.random() * 0.15));
  const candidate = retryAfterMs !== null ? Math.max(jittered, retryAfterMs) : jittered;
  return Math.min(maxMs, Math.max(0, candidate));
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * Production HTTP client calling the Python FastAPI internal `/internal/v1` service (#217).
 * Features per-call timeouts, exponential-backoff retries strictly for safe/idempotent calls,
 * circuit-breaker fail-fast protection, service-token + `X-Request-Id` propagation, and
 * 1:1 `ContractErrorCode` mapping so chat endpoints never hang or switch implementation manually.
 */
@Injectable()
export class HttpRagClient implements RagService {
  readonly providerName = 'real' as const;
  private readonly logger = new Logger(HttpRagClient.name);
  private readonly breaker: RagCircuitBreaker;
  private readonly fetchImpl: FetchLike;

  constructor(
    @Optional() private readonly configService?: ConfigService,
    @Optional() fetchImpl?: FetchLike,
    @Optional() circuitBreaker?: RagCircuitBreaker,
  ) {
    this.fetchImpl = fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    const rag = this.resolveRagConfig();
    this.breaker =
      circuitBreaker ??
      new RagCircuitBreaker({
        enabled: rag.client.circuitBreaker.enabled,
        failureThreshold: rag.client.circuitBreaker.failureThreshold,
        openDurationMs: rag.client.circuitBreaker.openDurationMs,
        halfOpenMaxProbes: rag.client.circuitBreaker.halfOpenMaxProbes,
      });
  }

  getCircuitBreakerState() {
    return this.breaker.getSnapshot();
  }

  resetCircuitBreaker(): void {
    this.breaker.reset();
  }

  private resolveRagConfig(): Pick<RagConfig, 'url' | 'serviceToken' | 'contractVersion' | 'provider' | 'client'> {
    const cfg = this.configService?.get<RagConfig>('rag');
    if (cfg) return cfg;
    const rawUrl = process.env.RAG_URL?.trim().replace(/\/+$/, '') || null;
    return {
      url: rawUrl,
      serviceToken: process.env.RAG_SERVICE_TOKEN?.trim() || null,
      contractVersion: process.env.RAG_CONTRACT_VERSION?.trim() || '1.0',
      provider: process.env.RAG_PROVIDER === 'real' ? 'real' : 'mock',
      client: {
        provider: process.env.RAG_PROVIDER === 'real' ? 'real' : 'mock',
        timeouts: {
          queryMs: 8000,
          ingestMs: 5000,
          healthMs: 2000,
          metricsMs: 2000,
        },
        retries: {
          maxRetries: 2,
          baseBackoffMs: 150,
          maxBackoffMs: 2000,
        },
        circuitBreaker: {
          enabled: true,
          failureThreshold: 5,
          openDurationMs: 15_000,
          halfOpenMaxProbes: 1,
        },
      },
    };
  }

  async query(request: RagQueryRequest): Promise<RagAnswerResponse> {
    const config = this.resolveRagConfig();
    const requestId = sanitizeRequestId(request.requestId ?? getRequestId());
    const contractVersion = request.contractVersion ?? config.contractVersion;
    const body = {
      ...request,
      contractVersion,
      requestId,
    };

    const answer = await this.executeCall<RagAnswerResponse>({
      operation: 'query',
      method: 'POST',
      path: '/internal/v1/query',
      body,
      requestId,
      contractVersionHeader: contractVersion,
      timeoutMs: config.client.timeouts.queryMs,
      // Query triggers non-idempotent LLM calls: fail fast without blind retry duplication.
      safeToRetry: false,
      config,
    });

    validateRagAnswerResponse(answer, requestId);
    return answer;
  }

  /**
   * Streams the answer from `POST /internal/v1/query/stream` (#258). Yields each `delta` as it arrives and ends with
   * the `final` event. An `error` event, a timeout (no event within `streamFirstByteMs`, or silence for
   * `streamIdleMs`, or more than `streamTotalMs` in all), a broken stream or a stream that ends without `final`
   * throws a `RagContractError`. Like `query` it never retries: generation is not idempotent. Aborting `signal` stops
   * the upstream request and the generator throws the abort error without counting against the circuit breaker.
   */
  async *queryStream(request: RagQueryRequest, options: RagQueryStreamOptions = {}): AsyncGenerator<RagStreamEvent, void, void> {
    const config = this.resolveRagConfig();
    const requestId = sanitizeRequestId(request.requestId ?? getRequestId());
    const contractVersion = request.contractVersion ?? config.contractVersion;
    const baseUrl = config.url?.trim().replace(/\/+$/, '');
    const token = config.serviceToken?.trim();
    if (!baseUrl || !token) {
      throw new RagContractError({
        errorCode: 'RAG_STORE_UNAVAILABLE',
        message: !baseUrl ? 'RAG_URL is not configured.' : 'RAG_SERVICE_TOKEN is not configured.',
        requestId,
        retryable: false,
      });
    }

    const timeouts = config.client.timeouts;
    const firstEventMs = timeouts.streamFirstByteMs ?? 30_000;
    const idleMs = timeouts.streamIdleMs ?? 15_000;
    const totalMs = timeouts.streamTotalMs ?? 120_000;
    const callerSignal = options.signal;

    const wasHalfOpen = this.breaker.acquirePermit(requestId);
    const started = Date.now();
    const controller = new AbortController();
    let timedOutBy = null as 'first event' | 'idle' | 'total' | null;
    let settled = false;
    let deltas = 0;
    const settle = (ok: boolean, countsTowardOpen = true): void => {
      if (settled) return;
      settled = true;
      if (ok) this.breaker.recordSuccess(wasHalfOpen);
      else this.breaker.recordFailure(wasHalfOpen, countsTowardOpen);
    };

    if (callerSignal?.aborted) {
      settle(false, false);
      throw callerSignal.reason instanceof Error ? callerSignal.reason : new DOMException('Aborted', 'AbortError');
    }
    const onCallerAbort = () => controller.abort();
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true });

    let phaseTimer: ReturnType<typeof setTimeout> | undefined;
    const arm = (ms: number, reason: 'first event' | 'idle'): void => {
      clearTimeout(phaseTimer);
      phaseTimer = setTimeout(() => {
        timedOutBy = reason;
        controller.abort();
      }, ms);
      phaseTimer.unref?.();
    };
    const totalTimer = setTimeout(() => {
      timedOutBy = 'total';
      controller.abort();
    }, totalMs);
    totalTimer.unref?.();

    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      arm(firstEventMs, 'first event');
      const response = await this.fetchImpl(`${baseUrl}/internal/v1/query/stream`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'X-Request-Id': requestId,
          'X-Orvia-Contract-Version': contractVersion,
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        body: JSON.stringify({ ...request, contractVersion, requestId, stream: true }),
        signal: controller.signal,
      });

      if (!response.ok) {
        const parsedBody = await response.json().catch(() => null);
        throw mapUpstreamErrorResponse(response.status, parsedBody, requestId);
      }
      if (!response.body) {
        throw new RagContractError({
          errorCode: 'RAG_INTERNAL_ERROR',
          message: 'RAG stream returned an empty response body',
          requestId,
          retryable: true,
        });
      }

      reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8');
      const parser = new SseParser();
      // fetch errors its body when the signal aborts; racing the read as well keeps a stalled body from hanging.
      const aborted = new Promise<never>((_resolve, reject) => {
        const fail = () => reject(new DOMException('Aborted', 'AbortError'));
        if (controller.signal.aborted) fail();
        else controller.signal.addEventListener('abort', fail, { once: true });
      });
      aborted.catch(() => undefined);
      for (;;) {
        const { done, value } = await Promise.race([reader.read(), aborted]);
        const text = done
          ? decoder.decode(undefined, { stream: false })
          : decoder.decode(value, { stream: true });
        if (text) {
          for (const frame of parser.push(text)) {
            const event = this.parseStreamFrame(frame, requestId);
            if (!event) continue;
            // The caller's own processing time must not count as upstream silence.
            clearTimeout(phaseTimer);
            if (event.type === 'final') {
              settle(true);
              emitStructuredStageLog(this.logger, {
                stage: 'rag_client_call',
                durationMs: Date.now() - started,
                result: 'ok',
                requestId,
                message: 'RAG query stream completed',
                meta: { operation: 'query_stream', deltas, circuitState: this.breaker.getSnapshot().state },
              });
              yield event;
              return;
            }
            deltas += 1;
            yield event;
            arm(idleMs, 'idle');
          }
        }
        if (done) break;
        // Between events, bytes alone (comments) do not prove progress: the phase timer keeps running.
      }
      parser.end();
      throw new RagContractError({
        errorCode: 'RAG_INTERNAL_ERROR',
        message: 'RAG stream ended before the final event',
        requestId,
        retryable: true,
      });
    } catch (err) {
      if (callerSignal?.aborted && timedOutBy === null) {
        settle(false, false);
        throw err;
      }
      const mapped =
        timedOutBy !== null
          ? new RagContractError({
              errorCode: 'RAG_TIMEOUT',
              message: `RAG query stream timed out (${timedOutBy}); please try again shortly.`,
              requestId,
              retryable: true,
              cause: err,
            })
          : mapTransportErrorToRagError(err, requestId, 'query_stream');
      settle(false, CIRCUIT_BREAKER_TRIP_CODES.has(mapped.errorCode));
      emitStructuredStageLog(this.logger, {
        stage: 'rag_client_call',
        durationMs: Date.now() - started,
        result: 'error',
        level: 'warn',
        requestId,
        message: 'RAG query stream failed',
        meta: {
          operation: 'query_stream',
          deltas,
          errorCode: mapped.errorCode,
          circuitState: this.breaker.getSnapshot().state,
        },
      });
      throw mapped;
    } finally {
      // Also runs when the caller stops early: free the connection and never leave a probe slot taken.
      settle(false, false);
      clearTimeout(phaseTimer);
      clearTimeout(totalTimer);
      callerSignal?.removeEventListener('abort', onCallerAbort);
      controller.abort();
      void reader?.cancel().catch(() => undefined);
    }
  }

  /** One SSE frame of the RAG stream; unknown events are ignored, an `error` event is thrown. */
  private parseStreamFrame(frame: SseFrame, requestId: string): RagStreamEvent | null {
    if (frame.event !== 'delta' && frame.event !== 'final' && frame.event !== 'error') return null;
    let data: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(frame.data);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
      data = parsed as Record<string, unknown>;
    } catch {
      throw new RagContractError({
        errorCode: 'RAG_INTERNAL_ERROR',
        message: `RAG stream sent a malformed ${frame.event} event`,
        requestId,
        retryable: true,
      });
    }

    if (frame.event === 'error') {
      throw mapUpstreamErrorResponse(500, data.error, requestId);
    }
    if (frame.event === 'delta') {
      if (typeof data.delta !== 'string' || !Number.isInteger(data.index)) {
        throw new RagContractError({
          errorCode: 'RAG_INTERNAL_ERROR',
          message: 'RAG stream sent an invalid delta event',
          requestId,
          retryable: true,
        });
      }
      return data.delta.length > 0 ? { type: 'delta', index: data.index as number, delta: data.delta } : null;
    }
    const answer = data.answer as RagAnswerResponse;
    validateRagAnswerResponse(answer, requestId);
    return { type: 'final', answer, replacedText: data.replacedText === true };
  }

  async search(request: RagSearchRequest): Promise<RagSearchResponse> {
    const config = this.resolveRagConfig();
    const requestId = sanitizeRequestId(request.requestId ?? getRequestId());
    const contractVersion = request.contractVersion ?? config.contractVersion;
    const response = await this.executeCall<RagSearchResponse>({
      operation: 'search',
      method: 'POST',
      path: '/internal/v1/search',
      body: { ...request, contractVersion, requestId },
      requestId,
      contractVersionHeader: contractVersion,
      timeoutMs: config.client.timeouts.queryMs,
      // Someone is waiting: fail fast and let them try again.
      safeToRetry: false,
      config,
    });

    validateRagSearchResponse(response, requestId);
    return response;
  }

  async triggerIngest(request: RagIngestRequestPayload): Promise<RagIngestAcceptedResponse> {
    const config = this.resolveRagConfig();
    const requestId = sanitizeRequestId(request.requestId ?? getRequestId());
    const contractVersion = request.contractVersion ?? config.contractVersion;
    const body = {
      ...request,
      contractVersion,
      requestId,
    };

    return this.executeCall<RagIngestAcceptedResponse>({
      operation: 'ingest',
      method: 'POST',
      path: '/internal/v1/ingest',
      body,
      requestId,
      contractVersionHeader: contractVersion,
      timeoutMs: config.client.timeouts.ingestMs,
      // /internal/v1/ingest enforces idempotencyKey deduplication server-side -> safe to retry.
      safeToRetry: true,
      config,
    });
  }

  async getIngestJobStatus(jobId: string, requestId?: string): Promise<RagIngestionJobStatus> {
    const config = this.resolveRagConfig();
    const cleanedId = jobId.trim().replace(/^\/+/, '');
    if (!cleanedId || cleanedId.includes('/')) {
      throw new RagContractError({
        errorCode: 'CONTRACT_VALIDATION_ERROR',
        message: 'jobId must be a single path identifier',
        requestId: sanitizeRequestId(requestId ?? getRequestId()),
        retryable: false,
      });
    }
    return this.executeCall<RagIngestionJobStatus>({
      operation: 'getIngestJobStatus',
      method: 'GET',
      path: `/internal/v1/ingest/jobs/${encodeURIComponent(cleanedId)}`,
      requestId: sanitizeRequestId(requestId ?? getRequestId()),
      timeoutMs: config.client.timeouts.ingestMs,
      safeToRetry: true,
      config,
    });
  }

  private validateReindexPathId(reindexId: string, requestId?: string): { cleanedId: string; resolvedReqId: string } {
    const resolvedReqId = sanitizeRequestId(requestId ?? getRequestId());
    const cleanedId = reindexId.trim().replace(/^\/+/, '');
    if (!cleanedId || cleanedId.includes('/')) {
      throw new RagContractError({
        errorCode: 'CONTRACT_VALIDATION_ERROR',
        message: 'reindexId must be a single path identifier',
        requestId: resolvedReqId,
        retryable: false,
      });
    }
    return { cleanedId, resolvedReqId };
  }

  async triggerReindex(request: RagReindexRequestPayload): Promise<RagReindexAcceptedResponse> {
    const config = this.resolveRagConfig();
    const requestId = sanitizeRequestId(request.requestId ?? getRequestId());
    const contractVersion = request.contractVersion ?? config.contractVersion;
    const scopePath =
      request.scope === 'document' || request.scope === 'version'
        ? 'version'
        : request.scope === 'space'
          ? 'space'
          : 'collection';

    return this.executeCall<RagReindexAcceptedResponse>({
      operation: `reindex_${scopePath}`,
      method: 'POST',
      path: `/internal/v1/reindex/${scopePath}`,
      body: {
        ...request,
        contractVersion,
        requestId,
      },
      requestId,
      contractVersionHeader: contractVersion,
      timeoutMs: config.client.timeouts.ingestMs,
      safeToRetry: true,
      config,
    });
  }

  async getReindexStatus(reindexId: string, requestId?: string): Promise<RagReindexStatusResponse> {
    const config = this.resolveRagConfig();
    const { cleanedId, resolvedReqId } = this.validateReindexPathId(reindexId, requestId);
    return this.executeCall<RagReindexStatusResponse>({
      operation: 'getReindexStatus',
      method: 'GET',
      path: `/internal/v1/reindex/${encodeURIComponent(cleanedId)}`,
      requestId: resolvedReqId,
      timeoutMs: config.client.timeouts.ingestMs,
      safeToRetry: true,
      config,
    });
  }

  async cutoverReindex(reindexId: string, requestId?: string): Promise<RagReindexStatusResponse> {
    const config = this.resolveRagConfig();
    const { cleanedId, resolvedReqId } = this.validateReindexPathId(reindexId, requestId);
    return this.executeCall<RagReindexStatusResponse>({
      operation: 'cutoverReindex',
      method: 'POST',
      path: `/internal/v1/reindex/${encodeURIComponent(cleanedId)}/cutover`,
      body: {},
      requestId: resolvedReqId,
      contractVersionHeader: config.contractVersion,
      timeoutMs: config.client.timeouts.ingestMs,
      safeToRetry: false,
      config,
    });
  }

  async cancelReindex(reindexId: string, requestId?: string): Promise<RagReindexStatusResponse> {
    const config = this.resolveRagConfig();
    const { cleanedId, resolvedReqId } = this.validateReindexPathId(reindexId, requestId);
    return this.executeCall<RagReindexStatusResponse>({
      operation: 'cancelReindex',
      method: 'POST',
      path: `/internal/v1/reindex/${encodeURIComponent(cleanedId)}/cancel`,
      body: {},
      requestId: resolvedReqId,
      contractVersionHeader: config.contractVersion,
      timeoutMs: config.client.timeouts.ingestMs,
      safeToRetry: false,
      config,
    });
  }

  async checkHealth(requestId?: string): Promise<RagHealthResponse> {
    const config = this.resolveRagConfig();
    return this.executeCall<RagHealthResponse>({
      operation: 'health',
      method: 'GET',
      path: '/internal/v1/health',
      requestId: sanitizeRequestId(requestId ?? getRequestId()),
      timeoutMs: config.client.timeouts.healthMs,
      safeToRetry: true,
      config,
    });
  }

  async getMetrics(requestId?: string): Promise<RagServiceMetricsResponse> {
    const config = this.resolveRagConfig();
    return this.executeCall<RagServiceMetricsResponse>({
      operation: 'metrics',
      method: 'GET',
      path: '/internal/v1/metrics',
      requestId: sanitizeRequestId(requestId ?? getRequestId()),
      timeoutMs: config.client.timeouts.metricsMs,
      safeToRetry: true,
      config,
    });
  }

  private async executeCall<T>(params: {
    operation: string;
    method: 'GET' | 'POST';
    path: string;
    body?: unknown;
    requestId: string;
    contractVersionHeader?: string;
    timeoutMs: number;
    safeToRetry: boolean;
    config: Pick<RagConfig, 'url' | 'serviceToken' | 'contractVersion' | 'provider' | 'client'>;
  }): Promise<T> {
    const { operation, method, path, body, requestId, contractVersionHeader, timeoutMs, safeToRetry, config } = params;
    const baseUrl = config.url?.trim().replace(/\/+$/, '');
    const token = config.serviceToken?.trim();

    if (!baseUrl || !token) {
      throw new RagContractError({
        errorCode: 'RAG_STORE_UNAVAILABLE',
        message: !baseUrl ? 'RAG_URL is not configured.' : 'RAG_SERVICE_TOKEN is not configured.',
        requestId,
        retryable: false,
      });
    }

    const endpoint = `${baseUrl}${path}`;
    const maxAttempts = safeToRetry ? 1 + Math.max(0, config.client.retries.maxRetries) : 1;
    let lastError: RagContractError | null = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const wasHalfOpen = this.breaker.acquirePermit(requestId);
      const started = Date.now();
      const timeoutController = new AbortController();
      const timeoutHandle = setTimeout(() => timeoutController.abort(), timeoutMs);
      timeoutHandle.unref?.();
      let retryAfterHeader: string | null = null;

      try {
        const headers: Record<string, string> = {
          Authorization: `Bearer ${token}`,
          'X-Request-Id': requestId,
          'X-Orvia-Contract-Version': contractVersionHeader ?? config.contractVersion,
        };
        if (body !== undefined) {
          headers['Content-Type'] = 'application/json';
        }

        const response = await this.fetchImpl(endpoint, {
          method,
          headers,
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: timeoutController.signal,
        });

        const parsedBody = await response.json().catch(() => null);
        if (response.ok) {
          if (!parsedBody || typeof parsedBody !== 'object') {
            const malformedErr = new RagContractError({
              errorCode: 'RAG_INTERNAL_ERROR',
              message: `RAG ${operation} returned non-JSON or empty HTTP ${response.status} body`,
              requestId,
              retryable: safeToRetry,
            });
            this.breaker.recordFailure(wasHalfOpen, true);
            lastError = malformedErr;
            throw malformedErr;
          }
          this.breaker.recordSuccess(wasHalfOpen);
          emitStructuredStageLog(this.logger, {
            stage: 'rag_client_call',
            durationMs: Date.now() - started,
            result: 'ok',
            requestId,
            message: `RAG ${operation} succeeded`,
            meta: {
              operation,
              method,
              path,
              attempt,
              statusCode: response.status,
              circuitState: this.breaker.getSnapshot().state,
            },
          });
          return parsedBody as T;
        }

        const contractErr = mapUpstreamErrorResponse(response.status, parsedBody, requestId);
        retryAfterHeader = response.headers.get('retry-after');
        const countsForBreaker =
          CIRCUIT_BREAKER_TRIP_CODES.has(contractErr.errorCode) || response.status >= 500 || response.status === 429;
        this.breaker.recordFailure(wasHalfOpen, countsForBreaker);
        lastError = contractErr;

        const canRetry =
          safeToRetry &&
          attempt < maxAttempts &&
          (RETRYABLE_HTTP_STATUS.has(response.status) || contractErr.retryable);
        emitStructuredStageLog(this.logger, {
          stage: 'rag_client_call',
          durationMs: Date.now() - started,
          result: 'failed',
          level: 'warn',
          requestId,
          message: `RAG ${operation} failed with HTTP ${response.status}`,
          meta: {
            operation,
            method,
            path,
            attempt,
            statusCode: response.status,
            errorCode: contractErr.errorCode,
            retrying: canRetry,
            circuitState: this.breaker.getSnapshot().state,
          },
        });

        if (!canRetry) {
          throw contractErr;
        }
      } catch (err) {
        if (err instanceof RagContractError && err === lastError) {
          throw err;
        }

        const mapped = mapTransportErrorToRagError(err, requestId, operation);
        const countsForBreaker = CIRCUIT_BREAKER_TRIP_CODES.has(mapped.errorCode);
        this.breaker.recordFailure(wasHalfOpen, countsForBreaker);
        lastError = mapped;

        const canRetry = safeToRetry && attempt < maxAttempts && mapped.retryable;
        emitStructuredStageLog(this.logger, {
          stage: 'rag_client_call',
          durationMs: Date.now() - started,
          result: 'error',
          level: 'warn',
          requestId,
          message: `RAG ${operation} transport failure`,
          meta: {
            operation,
            method,
            path,
            attempt,
            errorCode: mapped.errorCode,
            retrying: canRetry,
            circuitState: this.breaker.getSnapshot().state,
          },
        });

        if (!canRetry) {
          throw mapped;
        }
      } finally {
        clearTimeout(timeoutHandle);
      }

      const delayMs = computeBackoffMs(
        attempt,
        config.client.retries.baseBackoffMs,
        config.client.retries.maxBackoffMs,
        retryAfterHeader,
      );
      await sleep(delayMs);
    }

    throw lastError!;
  }
}
