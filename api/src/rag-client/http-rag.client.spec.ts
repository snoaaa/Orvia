import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { describe, expect, it, vi } from 'vitest';
import { runWithRequestContext } from '../common/observability/index.js';
import { RagCircuitBreaker } from './circuit-breaker.js';
import { HttpRagClient, type FetchLike } from './http-rag.client.js';
import { MockRagService } from './mock-rag.service.js';
import { RagClientModule } from './rag-client.module.js';
import { type RagQueryRequest, SEARCH_MAX_DOCUMENTS, SEARCH_MAX_HITS } from './rag-client.types.js';
import { RagContractError } from './rag-contract.error.js';
import { RAG_SERVICE, type RagService } from './rag-service.interface.js';

const schemaPath = fileURLToPath(
  new URL('../../../rag/schemas/internal-v1.contract.schema.json', import.meta.url),
);
const schemaBundle = JSON.parse(readFileSync(schemaPath, 'utf-8')) as {
  $id: string;
  $defs: Record<string, unknown>;
};
const ajv = new Ajv2020({ allErrors: true, strict: false });
(addFormatsModule as unknown as (a: Ajv2020) => Ajv2020)(ajv);
ajv.addSchema(schemaBundle, schemaBundle.$id);
const validateSearch = ajv.getSchema(`${schemaBundle.$id}#/$defs/RagSearchRequest`)!;
const validateAnswer = ajv.getSchema(`${schemaBundle.$id}#/$defs/RagAnswerResponse`)!;

function makeConfigService(overrides: Record<string, unknown> = {}): ConfigService {
  const rag = {
    url: 'http://127.0.0.1:8090',
    serviceToken: 'svc-secret-217',
    contractVersion: '1.0',
    provider: 'real',
    client: {
      provider: 'real',
      timeouts: { queryMs: 120, ingestMs: 120, healthMs: 80, metricsMs: 80 },
      retries: { maxRetries: 2, baseBackoffMs: 5, maxBackoffMs: 20 },
      circuitBreaker: { enabled: true, failureThreshold: 3, openDurationMs: 5000, halfOpenMaxProbes: 1 },
      ...(overrides.client as Record<string, unknown> | undefined),
    },
    outbox: {
      enabled: true,
      batchSize: 20,
      pollIntervalMs: 5000,
      leaseTimeoutMs: 60_000,
      requestTimeoutMs: 5000,
      maxAttempts: 10,
      baseBackoffMs: 1000,
      maxBackoffMs: 300_000,
    },
    spaceTrigger: {
      scheduledSweepEnabled: false,
      sweepIntervalMs: 300_000,
      stalePendingAfterMs: 60_000,
      includeErrorVersions: false,
      maxSpacesPerSweep: 50,
    },
    ...overrides,
  };
  return { get: (key: string) => (key === 'rag' ? rag : undefined) } as unknown as ConfigService;
}

function makeQuery(overrides: Partial<RagQueryRequest> = {}): RagQueryRequest {
  return {
    conversationId: randomUUID(),
    messageId: randomUUID(),
    question: 'Quels documents faut-il fournir ?',
    spaceIds: [randomUUID()],
    language: 'fr',
    accessFilter: {
      userId: randomUUID(),
      schoolIds: [randomUUID()],
      roleNames: ['student'],
      groupIds: [],
      allowAllSchools: false,
    },
    ...overrides,
  };
}

describe('HttpRagClient, MockRagService & RagClientModule (#217)', () => {
  it('RagClientModule switches cleanly between MockRagService and HttpRagClient via RAG_PROVIDER config', async () => {
    const prevProvider = process.env.RAG_PROVIDER;
    process.env.RAG_PROVIDER = 'mock';
    try {
      const modMock = await Test.createTestingModule({
        imports: [RagClientModule],
        providers: [{ provide: 'CONFIG_OVERRIDE', useValue: null }],
      })
        .overrideProvider(MockRagService)
        .useClass(MockRagService)
        .compile();
      expect(modMock.get<RagService>(RAG_SERVICE).providerName).toBe('mock');
      await modMock.close();
    } finally {
      if (prevProvider === undefined) {
        delete process.env.RAG_PROVIDER;
      } else {
        process.env.RAG_PROVIDER = prevProvider;
      }
    }

    const realModule = await Test.createTestingModule({
      imports: [RagClientModule],
    })
      .overrideProvider(HttpRagClient)
      .useValue(new HttpRagClient(makeConfigService({ provider: 'real' })))
      .overrideProvider(RAG_SERVICE)
      .useFactory({
        factory: (mockSvc: MockRagService, httpSvc: HttpRagClient) => {
          void mockSvc;
          return httpSvc;
        },
        inject: [MockRagService, HttpRagClient],
      })
      .compile();
    expect(realModule.get<RagService>(RAG_SERVICE).providerName).toBe('real');
    await realModule.close();
  });

  describe('search (#281)', () => {
    const access = { userId: randomUUID(), schoolIds: [randomUUID()], roleNames: ['STAFF'], groupIds: [], allowAllSchools: false };
    const hit = {
      chunkId: 'c1',
      documentId: randomUUID(),
      versionId: randomUUID(),
      pageNumber: 3,
      pageOrImageId: 'page-3',
      excerpt: 'A passage',
      zone: null,
    };
    const answering = (hits: unknown, contractVersion = '1.0') =>
      vi.fn<FetchLike>(async () => new Response(JSON.stringify({ contractVersion, requestId: 'r', hits }), { status: 200 }));

    it('posts a request that follows the shared contract', async () => {
      const fetchImpl = answering([hit]);
      const res = await new HttpRagClient(makeConfigService(), fetchImpl).search({
        query: 'student card',
        accessFilter: { ...access, managedSchoolIds: access.schoolIds },
        documentIds: Array.from({ length: SEARCH_MAX_DOCUMENTS }, () => randomUUID()),
        spaceIds: [],
        languages: ['fr'],
        language: 'fr',
        topK: SEARCH_MAX_HITS,
        expandQuery: false,
      });
      expect(res.hits).toHaveLength(1);
      const [url, init] = fetchImpl.mock.calls[0];
      expect(url).toBe('http://127.0.0.1:8090/internal/v1/search');
      expect(validateSearch(JSON.parse(init!.body as string)), JSON.stringify(validateSearch.errors)).toBe(true);
    });

    it.each([
      ['no hits', undefined, '1.0'],
      ['another contract version', [], '9.9'],
      ['a page 0', [{ ...hit, pageNumber: 0 }], '1.0'],
      ['a zone outside the page', [{ ...hit, zone: { x: 0.9, y: 0, width: 0.5, height: 0.1 } }], '1.0'],
    ])('rejects a response with %s', async (_case, hits, version) => {
      const client = new HttpRagClient(makeConfigService(), answering(hits, version));
      await expect(client.search({ query: 'card', accessFilter: access })).rejects.toMatchObject({ errorCode: 'RAG_INTERNAL_ERROR' });
    });

    it('does not repeat a failed search', async () => {
      const fetchImpl = vi.fn<FetchLike>(async () => new Response('{}', { status: 503 }));
      await expect(
        new HttpRagClient(makeConfigService(), fetchImpl).search({ query: 'card', accessFilter: access }),
      ).rejects.toMatchObject({ errorCode: 'RAG_STORE_UNAVAILABLE' });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    });

    it('MockRagService.search supports 2-character queries like TD (#281)', async () => {
      const docId = randomUUID();
      const verId = randomUUID();
      const findMany = vi.fn().mockResolvedValueOnce([
        {
          id: docId,
          title: 'TD Algèbre',
          tags: 'maths',
          space: { id: randomUUID(), schoolId: access.schoolIds[0], language: 'fr' },
          versions: [{ id: verId, versionNo: 1 }],
        },
      ]);
      const mockSvc = new MockRagService({ document: { findMany } } as never);
      const res = await mockSvc.search({ query: 'TD', accessFilter: access });
      expect(res.hits).toHaveLength(1);
      expect(res.hits[0].documentId).toBe(docId);
      expect(res.hits[0].score).toBe(1);
    });
  });

  it('MockRagService enforces accessFilter, produces schema-valid answers and insufficient-evidence cases', async () => {
    const mockSvc = new MockRagService();
    const grounded = await mockSvc.query(makeQuery());
    expect(validateAnswer(grounded)).toBe(true);
    expect(grounded.notEnoughEvidence).toBe(false);
    expect(grounded.citations).toHaveLength(1);

    const noEvidence = await mockSvc.query(makeQuery({ spaceIds: [] }));
    expect(validateAnswer(noEvidence)).toBe(true);
    expect(noEvidence.notEnoughEvidence).toBe(true);
    expect(noEvidence.citations).toEqual([]);

    await expect(
      mockSvc.query(
        makeQuery({
          accessFilter: { userId: randomUUID(), schoolIds: [], roleNames: [], groupIds: [], allowAllSchools: false },
        }),
      ),
    ).rejects.toMatchObject({ errorCode: 'RAG_ACCESS_FILTER_REQUIRED' });
  });

  it('MockRagService resolves real DB citations matching accessFilter and refuses when none match (#120)', async () => {
    const docId = randomUUID();
    const verId = randomUUID();
    const prefDocId = randomUUID();
    const prefVerId = randomUUID();
    const findMany = vi.fn().mockResolvedValueOnce([
      { id: docId, title: 'School Guide.pdf', versions: [{ id: verId, versionNo: 1 }] },
      { id: prefDocId, title: 'Preferred Guide.pdf', versions: [{ id: prefVerId, versionNo: 3 }] },
    ]);
    const mockPrisma = { document: { findMany } } as never;
    const mockSvc = new MockRagService(mockPrisma);

    const query = makeQuery({
      preferredDocumentIds: [prefDocId],
      accessFilter: {
        userId: randomUUID(),
        schoolIds: [randomUUID()],
        roleNames: ['PARENT_GUEST'],
        roleIds: [randomUUID()],
        groupIds: [randomUUID()],
        allowAllSchools: false,
      },
    });
    const res = await mockSvc.query(query);
    expect(res.notEnoughEvidence).toBe(false);
    expect(res.citations[0]).toMatchObject({
      documentId: prefDocId,
      versionId: prefVerId,
      documentName: 'Preferred Guide.pdf',
      versionNumber: 3,
      available: true,
    });
    const whereArg = findMany.mock.calls[0][0].where;
    // Guest-only accessFilter never matches school-wide rules
    expect(whereArg.access.some.OR).not.toContainEqual({ targetType: 'school' });

    findMany.mockResolvedValueOnce([]);
    const refused = await mockSvc.query(makeQuery());
    expect(refused.notEnoughEvidence).toBe(true);
    expect(refused.citations).toEqual([]);
  });

  it('carries Authorization Bearer service token, X-Request-Id, and X-Orvia-Contract-Version on every call', async () => {
    const calls: Array<{ url: string; headers: HeadersInit | undefined }> = [];
    const mockFetch: FetchLike = async (url, init) => {
      calls.push({ url, headers: init?.headers });
      return new Response(
        JSON.stringify({
          contractVersion: '1.0',
          requestId: 'req-trace-217',
          id: randomUUID(),
          conversationId: randomUUID(),
          role: 'assistant',
          content: 'Réponse vérifiée [1].',
          modelUsed: 'deepseek-v4-flash',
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
              excerpt: 'Extrait officiel.',
              available: true,
            },
          ],
          createdAt: '2026-12-07T00:00:00.000Z',
          updatedAt: '2026-12-07T00:00:01.000Z',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const client = new HttpRagClient(makeConfigService(), mockFetch);
    const answer = await runWithRequestContext('req-trace-217', () => client.query(makeQuery()));
    expect(validateAnswer(answer)).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('http://127.0.0.1:8090/internal/v1/query');
    expect(calls[0].headers).toMatchObject({
      Authorization: 'Bearer svc-secret-217',
      'X-Request-Id': 'req-trace-217',
      'X-Orvia-Contract-Version': '1.0',
      'Content-Type': 'application/json',
    });
  });

  it('retries safe calls (health & idempotent ingest) with backoff, while failing fast on unsafe query timeouts', async () => {
    let healthAttempts = 0;
    const healthFetch: FetchLike = async () => {
      healthAttempts += 1;
      if (healthAttempts < 3) {
        return new Response(
          JSON.stringify({
            contractVersion: '1.0',
            errorCode: 'RAG_STORE_UNAVAILABLE',
            message: 'Warming up',
            retryable: true,
          }),
          { status: 503, headers: { 'Retry-After': '0' } },
        );
      }
      return new Response(
        JSON.stringify({
          status: 'ok',
          service: 'orvia-rag',
          version: '0.1.0',
          environment: 'test',
          api_prefix: '/internal/v1',
          contract_version: '1.0',
        }),
        { status: 200 },
      );
    };

    const client = new HttpRagClient(makeConfigService(), healthFetch);
    const health = await client.checkHealth('req-hb');
    expect(health.status).toBe('ok');
    expect(healthAttempts).toBe(3);

    // Unsafe query() must NOT retry on slow timeout; aborts cleanly at queryMs and returns RAG_TIMEOUT (504).
    const slowFetch = vi.fn<FetchLike>(async (_url, init) => {
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    });
    const timeoutClient = new HttpRagClient(
      makeConfigService({
        client: {
          provider: 'real',
          timeouts: { queryMs: 60, ingestMs: 60, healthMs: 60, metricsMs: 60 },
          retries: { maxRetries: 2, baseBackoffMs: 5, maxBackoffMs: 20 },
          circuitBreaker: { enabled: false, failureThreshold: 5, openDurationMs: 1000, halfOpenMaxProbes: 1 },
        },
      }),
      slowFetch,
    );
    await expect(timeoutClient.query(makeQuery())).rejects.toMatchObject({
      errorCode: 'RAG_TIMEOUT',
      retryable: true,
    });
    expect(slowFetch).toHaveBeenCalledTimes(1);
  });

  it('maps contract errors cleanly and trips circuit breaker on outage without hitting upstream while open', async () => {
    let fetchCalls = 0;
    const outageFetch: FetchLike = async () => {
      fetchCalls += 1;
      return new Response(
        JSON.stringify({
          contractVersion: '1.0',
          errorCode: 'RAG_BUDGET_EXCEEDED',
          message: 'Rate limit exceeded with token=Bearer my-secret',
          requestId: 'req-cb',
          retryable: true,
        }),
        { status: 429 },
      );
    };

    const breaker = new RagCircuitBreaker({
      enabled: true,
      failureThreshold: 2,
      openDurationMs: 10_000,
      halfOpenMaxProbes: 1,
    });
    const client = new HttpRagClient(makeConfigService(), outageFetch, breaker);

    try {
      await client.query(makeQuery());
      throw new Error('Expected failure');
    } catch (err) {
      expect(err).toBeInstanceOf(RagContractError);
      const ce = err as RagContractError;
      expect(ce.errorCode).toBe('RAG_BUDGET_EXCEEDED');
      expect(ce.getStatus()).toBe(429);
      expect(ce.message).not.toContain('my-secret');
    }

    await expect(client.query(makeQuery())).rejects.toMatchObject({ errorCode: 'RAG_BUDGET_EXCEEDED' });
    expect(breaker.getSnapshot().state).toBe('open');
    expect(fetchCalls).toBe(2);

    // Third call fails instantaneously via circuit breaker with zero network call.
    await expect(client.query(makeQuery())).rejects.toMatchObject({
      errorCode: 'RAG_STORE_UNAVAILABLE',
      retryable: true,
    });
    expect(fetchCalls).toBe(2);
  });
});
