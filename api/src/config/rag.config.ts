import { createHash, timingSafeEqual } from 'node:crypto';

export type RagProviderMode = 'mock' | 'real';

export interface RagClientTimeoutsConfig {
  queryMs: number;
  ingestMs: number;
  healthMs: number;
  metricsMs: number;
}

export interface RagClientRetryConfig {
  maxRetries: number;
  baseBackoffMs: number;
  maxBackoffMs: number;
}

export interface RagCircuitBreakerConfig {
  enabled: boolean;
  failureThreshold: number;
  openDurationMs: number;
  halfOpenMaxProbes: number;
}

export interface RagClientConfig {
  provider: RagProviderMode;
  timeouts: RagClientTimeoutsConfig;
  retries: RagClientRetryConfig;
  circuitBreaker: RagCircuitBreakerConfig;
}

export interface RagOutboxConfig {
  enabled: boolean;
  batchSize: number;
  pollIntervalMs: number;
  leaseTimeoutMs: number;
  requestTimeoutMs: number;
  maxAttempts: number;
  baseBackoffMs: number;
  maxBackoffMs: number;
}

export interface RagSpaceTriggerConfig {
  scheduledSweepEnabled: boolean;
  sweepIntervalMs: number;
  stalePendingAfterMs: number;
  includeErrorVersions: boolean;
  maxSpacesPerSweep: number;
}

export interface RagConfig {
  url: string | null;
  serviceToken: string | null;
  callbackToken: string | null;
  callbackTokenPrevious: string | null;
  contractVersion: string;
  provider: RagProviderMode;
  client: RagClientConfig;
  outbox: RagOutboxConfig;
  spaceTrigger: RagSpaceTriggerConfig;
}

function parseProviderMode(raw: string | undefined): RagProviderMode {
  const cleaned = raw?.trim().toLowerCase();
  if (!cleaned || cleaned === 'mock') return 'mock';
  if (cleaned === 'real') return 'real';
  throw new Error(`RAG_PROVIDER must be 'mock' or 'real' (got '${raw}')`);
}

function constantTimeEquals(a: string, b: string): boolean {
  const hashA = createHash('sha256').update(a, 'utf8').digest();
  const hashB = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(hashA, hashB);
}

function parsePositiveInt(raw: string | undefined, fallback: number, minimum = 1): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < minimum) {
    return fallback;
  }
  return parsed;
}

function normalizeUrl(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('RAG_URL must be a valid http:// or https:// URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`RAG_URL protocol '${parsed.protocol}' is unsupported; use http: or https:.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('RAG_URL must not contain embedded credentials; use RAG_SERVICE_TOKEN instead.');
  }
  return trimmed.replace(/\/+$/, '');
}

export const ragConfig = (): { rag: RagConfig } => {
  const isProduction = process.env.NODE_ENV === 'production';
  const url = normalizeUrl(process.env.RAG_URL);
  const serviceToken = process.env.RAG_SERVICE_TOKEN?.trim() || null;
  const callbackToken = process.env.RAG_BACKEND_CALLBACK_TOKEN?.trim() || null;
  const callbackTokenPrevious = process.env.RAG_BACKEND_CALLBACK_TOKEN_PREVIOUS?.trim() || null;
  const contractVersion = process.env.RAG_CONTRACT_VERSION?.trim() || '1.0';

  const enabledEnv = process.env.RAG_OUTBOX_ENABLED?.trim().toLowerCase();
  const enabled = enabledEnv === 'false' ? false : enabledEnv === 'true' ? true : Boolean(url);
  const sweepEnv = process.env.RAG_SPACE_REINDEX_SWEEP_ENABLED?.trim().toLowerCase();
  const scheduledSweepEnabled = sweepEnv === 'true';
  const provider = parseProviderMode(process.env.RAG_PROVIDER);
  const circuitBreakerEnv = process.env.RAG_CIRCUIT_BREAKER_ENABLED?.trim().toLowerCase();
  const circuitBreakerEnabled = circuitBreakerEnv !== 'false';

  if (isProduction && (enabled || provider === 'real') && (!url || !serviceToken)) {
    throw new Error('RAG_URL and RAG_SERVICE_TOKEN must be configured in production when RAG client or outbox dispatch is enabled.');
  }
  if (
    serviceToken &&
    ((callbackToken && constantTimeEquals(serviceToken, callbackToken)) ||
      (callbackTokenPrevious && constantTimeEquals(serviceToken, callbackTokenPrevious)))
  ) {
    throw new Error('RAG_BACKEND_CALLBACK_TOKEN must differ from RAG_SERVICE_TOKEN.');
  }

  return {
    rag: {
      url,
      serviceToken,
      callbackToken,
      callbackTokenPrevious,
      contractVersion,
      provider,
      client: {
        provider,
        timeouts: {
          queryMs: parsePositiveInt(process.env.RAG_QUERY_TIMEOUT_MS, 8000, 50),
          ingestMs: parsePositiveInt(process.env.RAG_INGEST_TIMEOUT_MS, 5000, 50),
          healthMs: parsePositiveInt(process.env.RAG_HEALTH_TIMEOUT_MS, 2000, 50),
          metricsMs: parsePositiveInt(process.env.RAG_METRICS_TIMEOUT_MS, 2000, 50),
        },
        retries: {
          maxRetries: parsePositiveInt(process.env.RAG_CLIENT_MAX_RETRIES, 2, 0),
          baseBackoffMs: parsePositiveInt(process.env.RAG_CLIENT_BASE_BACKOFF_MS, 150, 0),
          maxBackoffMs: parsePositiveInt(process.env.RAG_CLIENT_MAX_BACKOFF_MS, 2000, 10),
        },
        circuitBreaker: {
          enabled: circuitBreakerEnabled,
          failureThreshold: parsePositiveInt(process.env.RAG_CIRCUIT_BREAKER_FAILURE_THRESHOLD, 5, 1),
          openDurationMs: parsePositiveInt(process.env.RAG_CIRCUIT_BREAKER_OPEN_MS, 15_000, 50),
          halfOpenMaxProbes: parsePositiveInt(process.env.RAG_CIRCUIT_BREAKER_HALF_OPEN_PROBES, 1, 1),
        },
      },
      outbox: {
        enabled,
        batchSize: parsePositiveInt(process.env.RAG_OUTBOX_BATCH_SIZE, 20),
        pollIntervalMs: parsePositiveInt(process.env.RAG_OUTBOX_POLL_INTERVAL_MS, 5000, 10),
        leaseTimeoutMs: parsePositiveInt(process.env.RAG_OUTBOX_LEASE_TIMEOUT_MS, 60_000, 10),
        requestTimeoutMs: parsePositiveInt(process.env.RAG_OUTBOX_REQUEST_TIMEOUT_MS, 5000, 50),
        maxAttempts: parsePositiveInt(process.env.RAG_OUTBOX_MAX_ATTEMPTS, 10),
        baseBackoffMs: parsePositiveInt(process.env.RAG_OUTBOX_BASE_BACKOFF_MS, 1000, 10),
        maxBackoffMs: parsePositiveInt(process.env.RAG_OUTBOX_MAX_BACKOFF_MS, 300_000, 10),
      },
      spaceTrigger: {
        scheduledSweepEnabled,
        sweepIntervalMs: parsePositiveInt(process.env.RAG_SPACE_REINDEX_INTERVAL_MS, 300_000, 50),
        stalePendingAfterMs: parsePositiveInt(process.env.RAG_SPACE_REINDEX_STALE_MS, 60_000, 10),
        includeErrorVersions: process.env.RAG_SPACE_REINDEX_INCLUDE_ERRORS === 'true',
        maxSpacesPerSweep: parsePositiveInt(process.env.RAG_SPACE_REINDEX_MAX_SPACES, 50),
      },
    },
  };
};
