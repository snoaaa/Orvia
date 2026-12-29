import { createHash, timingSafeEqual } from 'node:crypto';

export type RagProviderMode = 'mock' | 'real';

export interface RagClientTimeoutsConfig {
  queryMs: number;
  ingestMs: number;
  healthMs: number;
  metricsMs: number;
  /** Streamed answers (#258): until the first event, between two events, and for the whole stream. */
  streamFirstByteMs?: number;
  streamIdleMs?: number;
  streamTotalMs?: number;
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

export interface RagModelPriceConfig {
  inputPer1mUsd: number;
  outputPer1mUsd: number;
}

export interface RagPricingConfig {
  defaultInputPer1mUsd: number;
  defaultOutputPer1mUsd: number;
  models: Record<string, RagModelPriceConfig>;
}

export interface RagLimitsConfig {
  dailyUserQuestionLimit: number | null;
  dailySchoolQuestionLimit: number | null;
  dailyBudgetUsd: number | null;
  dailyBudgetWarnRatio: number;
}

export interface RagBudgetFallbackConfig {
  enabled: boolean;
  url: string | null;
  serviceToken: string | null;
  timeoutMs: number;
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
  pricing?: RagPricingConfig;
  limits?: RagLimitsConfig;
  budgetFallback?: RagBudgetFallbackConfig;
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

function parseNonNegativeFloat(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return fallback;
  }
  return parsed;
}

function isLimitDisabledLiteral(trimmed: string): boolean {
  const lower = trimmed.toLowerCase();
  return lower === '0' || lower === 'none' || lower === 'unlimited' || lower === 'off' || lower === 'false';
}

function parseOptionalPositiveInt(raw: string | undefined, fallback: number | null): number | null {
  const trimmed = raw?.trim();
  if (!trimmed) return fallback;
  if (isLimitDisabledLiteral(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return fallback;
  }
  return parsed;
}

function parseOptionalPositiveFloat(raw: string | undefined, fallback: number | null): number | null {
  const trimmed = raw?.trim();
  if (!trimmed) return fallback;
  if (isLimitDisabledLiteral(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return parsed;
}

function parseWarnRatio(raw: string | undefined, fallback = 0.7): number {
  const trimmed = raw?.trim();
  if (!trimmed) return fallback;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 1) {
    return fallback;
  }
  return Math.round(parsed * 1000) / 1000;
}

export function getDefaultRagLimitsConfig(): RagLimitsConfig {
  return {
    dailyUserQuestionLimit: 100,
    dailySchoolQuestionLimit: 2000,
    dailyBudgetUsd: 10.0,
    dailyBudgetWarnRatio: 0.7,
  };
}

export function getDefaultRagBudgetFallbackConfig(): RagBudgetFallbackConfig {
  return {
    enabled: false,
    url: null,
    serviceToken: null,
    timeoutMs: 8000,
  };
}

export function resolveRagLimitsFromEnv(env: NodeJS.ProcessEnv = process.env): RagLimitsConfig {
  return {
    dailyUserQuestionLimit: parseOptionalPositiveInt(env.RAG_DAILY_USER_QUESTION_LIMIT, 100),
    dailySchoolQuestionLimit: parseOptionalPositiveInt(env.RAG_DAILY_SCHOOL_QUESTION_LIMIT, 2000),
    dailyBudgetUsd: parseOptionalPositiveFloat(env.RAG_DAILY_BUDGET_USD, 10.0),
    dailyBudgetWarnRatio: parseWarnRatio(env.RAG_DAILY_BUDGET_WARN_RATIO, 0.7),
  };
}

export function resolveRagBudgetFallbackFromEnv(env: NodeJS.ProcessEnv = process.env): RagBudgetFallbackConfig {
  const url = normalizeUrl(env.RAG_BUDGET_FALLBACK_URL, 'RAG_BUDGET_FALLBACK_URL');
  const serviceToken = env.RAG_BUDGET_FALLBACK_SERVICE_TOKEN?.trim() || env.RAG_SERVICE_TOKEN?.trim() || null;
  return {
    enabled: Boolean(url),
    url,
    serviceToken,
    timeoutMs: parsePositiveInt(env.RAG_BUDGET_FALLBACK_TIMEOUT_MS, 8000, 50),
  };
}

export const DEFAULT_RAG_MODEL_PRICING: Record<string, RagModelPriceConfig> = {
  'deepseek-chat': { inputPer1mUsd: 0.14, outputPer1mUsd: 0.28 },
  'deepseek-reasoner': { inputPer1mUsd: 0.55, outputPer1mUsd: 2.19 },
  'gpt-4o-mini': { inputPer1mUsd: 0.15, outputPer1mUsd: 0.6 },
  'gpt-4o': { inputPer1mUsd: 2.5, outputPer1mUsd: 10.0 },
  'mock-rag-v1': { inputPer1mUsd: 0, outputPer1mUsd: 0 },
  'policy-no-access': { inputPer1mUsd: 0, outputPer1mUsd: 0 },
  'policy-no-evidence': { inputPer1mUsd: 0, outputPer1mUsd: 0 },
  'policy-moderation': { inputPer1mUsd: 0, outputPer1mUsd: 0 },
  'policy-budget-limit': { inputPer1mUsd: 0, outputPer1mUsd: 0 },
};

function parseModelPricingMap(raw: string | undefined): Record<string, RagModelPriceConfig> {
  const models: Record<string, RagModelPriceConfig> = { ...DEFAULT_RAG_MODEL_PRICING };
  const trimmed = raw?.trim();
  if (!trimmed) return models;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error('RAG_MODEL_PRICING_JSON must be valid JSON mapping model names to token prices.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('RAG_MODEL_PRICING_JSON must be a JSON object.');
  }
  for (const [modelName, entry] of Object.entries(parsed)) {
    const key = modelName.trim().toLowerCase();
    if (!key || !entry || typeof entry !== 'object' || Array.isArray(entry)) {
      continue;
    }
    const priceRecord = entry as Record<string, unknown>;
    const input = Number(priceRecord.inputPer1mUsd ?? priceRecord.input ?? 0);
    const output = Number(priceRecord.outputPer1mUsd ?? priceRecord.output ?? 0);
    if (Number.isFinite(input) && input >= 0 && Number.isFinite(output) && output >= 0) {
      models[key] = { inputPer1mUsd: input, outputPer1mUsd: output };
    }
  }
  return models;
}

export function getDefaultRagPricingConfig(): RagPricingConfig {
  return {
    defaultInputPer1mUsd: 0.14,
    defaultOutputPer1mUsd: 0.28,
    models: { ...DEFAULT_RAG_MODEL_PRICING },
  };
}

/** Computes USD cost for a single RAG call from configured per-1M token prices (#264). */
export function computeRagCostFromUsage(params: {
  modelUsed: string;
  tokensIn: number;
  tokensOut: number;
  reportedCost?: number | null;
  pricing?: RagPricingConfig | null;
}): number {
  const tokensIn = Math.max(0, Number.isFinite(params.tokensIn) ? params.tokensIn : 0);
  const tokensOut = Math.max(0, Number.isFinite(params.tokensOut) ? params.tokensOut : 0);
  const reportedCost =
    typeof params.reportedCost === 'number' && Number.isFinite(params.reportedCost) && params.reportedCost >= 0
      ? params.reportedCost
      : null;

  const pricing = params.pricing ?? getDefaultRagPricingConfig();
  const normalizedModel = params.modelUsed.trim().toLowerCase();
  const modelPrice = pricing.models[normalizedModel];

  if (modelPrice) {
    if (tokensIn === 0 && tokensOut === 0 && reportedCost !== null) {
      return Math.round(reportedCost * 1e8) / 1e8;
    }
    const raw = (tokensIn * modelPrice.inputPer1mUsd + tokensOut * modelPrice.outputPer1mUsd) / 1_000_000;
    return Math.round(raw * 1e8) / 1e8;
  }

  if (reportedCost !== null && reportedCost > 0) {
    return Math.round(reportedCost * 1e8) / 1e8;
  }

  if (tokensIn === 0 && tokensOut === 0) {
    return 0;
  }

  const fallbackRaw =
    (tokensIn * pricing.defaultInputPer1mUsd + tokensOut * pricing.defaultOutputPer1mUsd) / 1_000_000;
  return Math.round(fallbackRaw * 1e8) / 1e8;
}

function normalizeUrl(raw: string | undefined, envName = 'RAG_URL'): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${envName} must be a valid http:// or https:// URL.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${envName} protocol '${parsed.protocol}' is unsupported; use http: or https:.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${envName} must not contain embedded credentials; use service tokens instead.`);
  }
  return trimmed.replace(/\/+$/, '');
}

export const ragConfig = (): { rag: RagConfig } => {
  const isProduction = process.env.NODE_ENV === 'production';
  const url = normalizeUrl(process.env.RAG_URL, 'RAG_URL');
  const serviceToken = process.env.RAG_SERVICE_TOKEN?.trim() || null;
  const limits = resolveRagLimitsFromEnv(process.env);
  const budgetFallback = resolveRagBudgetFallbackFromEnv(process.env);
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
          streamFirstByteMs: parsePositiveInt(process.env.RAG_STREAM_FIRST_BYTE_TIMEOUT_MS, 30_000, 50),
          streamIdleMs: parsePositiveInt(process.env.RAG_STREAM_IDLE_TIMEOUT_MS, 15_000, 50),
          streamTotalMs: parsePositiveInt(process.env.RAG_STREAM_TOTAL_TIMEOUT_MS, 120_000, 50),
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
      pricing: {
        defaultInputPer1mUsd: parseNonNegativeFloat(process.env.RAG_LLM_INPUT_PRICE_PER_1M, 0.14),
        defaultOutputPer1mUsd: parseNonNegativeFloat(process.env.RAG_LLM_OUTPUT_PRICE_PER_1M, 0.28),
        models: parseModelPricingMap(process.env.RAG_MODEL_PRICING_JSON),
      },
      limits,
      budgetFallback,
    },
  };
};
