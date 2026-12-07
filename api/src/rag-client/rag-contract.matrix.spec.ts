import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { HttpRagClient } from './http-rag.client.js';
import { MockRagService } from './mock-rag.service.js';
import type { RagAnswerResponse } from './rag-client.types.js';
import { RagContractError } from './rag-contract.error.js';
import {
  getContractSchemaValidators,
  makeValidQueryRequest,
  registerRagServiceContractTests,
  startSchemaValidatedRagHttpStub,
} from './rag-contract.shared-suite.js';
import { SUPPORTED_CONTRACT_VERSION, validateRagAnswerResponse } from './rag-contract.validator.js';

function makeMockService(): MockRagService {
  return new MockRagService();
}

function makeBrokenAnswer(overrides: Partial<RagAnswerResponse> = {}): RagAnswerResponse {
  return {
    contractVersion: SUPPORTED_CONTRACT_VERSION,
    requestId: 'req-broken-check',
    id: randomUUID(),
    conversationId: randomUUID(),
    role: 'assistant',
    content: 'Claim grounded here [1].',
    modelUsed: 'deepseek-chat',
    status: 'done',
    notEnoughEvidence: false,
    citations: [
      {
        id: randomUUID(),
        marker: 1,
        documentId: randomUUID(),
        versionId: randomUUID(),
        documentName: 'Guide.pdf',
        versionNumber: 1,
        pageOrImageId: 'page-1',
        excerpt: 'Official excerpt.',
        zone: { x: 0.1, y: 0.1, width: 0.5, height: 0.2 },
        available: true,
      },
    ],
    createdAt: '2026-12-07T00:00:00.000Z',
    updatedAt: '2026-12-07T00:00:01.000Z',
    ...overrides,
  };
}

// 1. Run shared suite against MockRagService (always executes in unit/CI suite).
const mockInstance = makeMockService();
registerRagServiceContractTests('MockRagService', () => ({
  getService: () => mockInstance,
  simulateNextProviderError: (fault) => {
    mockInstance.setNextFault(fault);
  },
  reset: () => {
    mockInstance.setNextFault(null);
  },
}));

// 2. Run exact same shared suite against HttpRagClient over real loopback HTTP validated by internal-v1 schema.
let stubHandle: Awaited<ReturnType<typeof startSchemaValidatedRagHttpStub>> | null = null;
let realHttpClient: HttpRagClient | null = null;

async function ensureHttpClientHarness(): Promise<HttpRagClient> {
  if (!stubHandle) {
    stubHandle = await startSchemaValidatedRagHttpStub('contract-matrix-token-218');
  }
  if (!realHttpClient) {
    const ragCfg = {
      url: stubHandle.baseUrl,
      serviceToken: 'contract-matrix-token-218',
      contractVersion: SUPPORTED_CONTRACT_VERSION,
      provider: 'real' as const,
      client: {
        provider: 'real' as const,
        timeouts: { queryMs: 1000, ingestMs: 1000, healthMs: 500, metricsMs: 500 },
        retries: { maxRetries: 0, baseBackoffMs: 1, maxBackoffMs: 5 },
        circuitBreaker: { enabled: false, failureThreshold: 5, openDurationMs: 1000, halfOpenMaxProbes: 1 },
      },
    };
    realHttpClient = new HttpRagClient({ get: (k: string) => (k === 'rag' ? ragCfg : undefined) } as never);
  }
  return realHttpClient;
}

registerRagServiceContractTests('HttpRagClient (real HTTP schema-validated boundary)', () => ({
  getService: () => ensureHttpClientHarness(),
  simulateNextProviderError: (fault) => {
    stubHandle?.armNextFault(fault);
  },
  reset: () => {
    realHttpClient?.resetCircuitBreaker();
  },
}));

afterAll(async () => {
  await stubHandle?.close();
});

describe('Contract guard meta-tests: broken contracts fail loudly (#218)', () => {
  const { validateAnswerSchema } = getContractSchemaValidators();

  it('rejects answers with unmapped inline markers, evidence contradictions, out-of-bounds zones, and schema drift', () => {
    const baseValid = makeBrokenAnswer();
    expect(validateAnswerSchema(baseValid)).toBe(true);
    expect(() => validateRagAnswerResponse(baseValid, 'req-ok')).not.toThrow();

    // Case A: inline marker [2] has no corresponding citation entry
    expect(() =>
      validateRagAnswerResponse(
        makeBrokenAnswer({ content: 'First fact [1] and fabricated claim [2].' }),
        'req-dangling',
      ),
    ).toThrowError(RagContractError);

    // Case B: notEnoughEvidence=true with citations or inline markers
    expect(() =>
      validateRagAnswerResponse(makeBrokenAnswer({ notEnoughEvidence: true }), 'req-contradiction'),
    ).toThrowError(RagContractError);
    expect(() =>
      validateRagAnswerResponse(
        makeBrokenAnswer({
          notEnoughEvidence: true,
          citations: [],
          content: 'Not enough evidence [1].',
        }),
        'req-marker-on-refusal',
      ),
    ).toThrowError(RagContractError);

    // Case C: out-of-range CitationZone bounds
    const badZoneAnswer = makeBrokenAnswer({
      citations: [
        {
          ...baseValid.citations[0],
          zone: { x: 0.7, y: 0.2, width: 0.5, height: 0.2 },
        },
      ],
    });
    expect(() => validateRagAnswerResponse(badZoneAnswer, 'req-zone')).toThrowError(RagContractError);

    // Case D: schema-level violation (unknown contractVersion) rejected by both Ajv2020 and runtime validator
    const drifted = makeBrokenAnswer({ contractVersion: '9.9' });
    expect(validateAnswerSchema(drifted)).toBe(false);
    expect(() => validateRagAnswerResponse(drifted, 'req-drift')).toThrowError(RagContractError);
  });

  it('HttpRagClient rejects a malformed upstream RAG answer at runtime instead of passing bad data to backend callers', async () => {
    const brokenClient = new HttpRagClient(
      {
        get: (key: string) =>
          key === 'rag'
            ? {
                url: 'http://127.0.0.1:8099',
                serviceToken: 'tok-broken',
                contractVersion: '1.0',
                provider: 'real',
                client: {
                  provider: 'real',
                  timeouts: { queryMs: 500, ingestMs: 500, healthMs: 500, metricsMs: 500 },
                  retries: { maxRetries: 0, baseBackoffMs: 1, maxBackoffMs: 5 },
                  circuitBreaker: { enabled: false, failureThreshold: 5, openDurationMs: 1000, halfOpenMaxProbes: 1 },
                },
              }
            : undefined,
      } as never,
      async () =>
        new Response(
          JSON.stringify(makeBrokenAnswer({ content: 'Grounded [1] plus hallucinated marker [3].' })),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );

    await expect(brokenClient.query(makeValidQueryRequest())).rejects.toMatchObject({
      errorCode: 'RAG_INTERNAL_ERROR',
    });
  });

  it('HttpRagClient rejects non-JSON HTML 200 OK proxy responses without counting a circuit-breaker success', async () => {
    const htmlClient = new HttpRagClient(
      {
        get: (key: string) =>
          key === 'rag'
            ? {
                url: 'http://127.0.0.1:8099',
                serviceToken: 'tok-html',
                contractVersion: '1.0',
                provider: 'real',
                client: {
                  provider: 'real',
                  timeouts: { queryMs: 500, ingestMs: 500, healthMs: 500, metricsMs: 500 },
                  retries: { maxRetries: 0, baseBackoffMs: 1, maxBackoffMs: 5 },
                  circuitBreaker: { enabled: true, failureThreshold: 2, openDurationMs: 1000, halfOpenMaxProbes: 1 },
                },
              }
            : undefined,
      } as never,
      async () =>
        new Response('<html><body>Bad Gateway</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
    );

    await expect(htmlClient.checkHealth('req-html-200')).rejects.toMatchObject({
      errorCode: 'RAG_INTERNAL_ERROR',
    });
    expect(htmlClient.getCircuitBreakerState().consecutiveFailures).toBe(1);
  });
});
