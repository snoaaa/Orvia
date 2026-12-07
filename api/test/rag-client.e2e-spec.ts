import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ragConfig } from '../src/config/rag.config.js';
import { RagClientModule, RAG_SERVICE, type RagQueryRequest, type RagService } from '../src/rag-client/index.js';

/**
 * E2E verification for #217:
 * Boots NestJS DI container with ConfigModule (`ragConfig`) + `RagClientModule` against:
 * - `RAG_PROVIDER=mock` (`MockRagService`)
 * - `RAG_PROVIDER=real` (`HttpRagClient` communicating over real HTTP loopback to a RAG stub server)
 */
describe('RAG client provider selection & HTTP contract (e2e) (#217)', () => {
  let server: Server;
  let ragBaseUrl = '';
  const serviceToken = 'e2e-rag-token-217';
  const observedHeaders: Array<{ auth?: string; reqId?: string; version?: string; url?: string }> = [];
  let simulateOutage = false;

  const envBackup = {
    RAG_PROVIDER: process.env.RAG_PROVIDER,
    RAG_URL: process.env.RAG_URL,
    RAG_SERVICE_TOKEN: process.env.RAG_SERVICE_TOKEN,
    RAG_CIRCUIT_BREAKER_FAILURE_THRESHOLD: process.env.RAG_CIRCUIT_BREAKER_FAILURE_THRESHOLD,
    RAG_CIRCUIT_BREAKER_OPEN_MS: process.env.RAG_CIRCUIT_BREAKER_OPEN_MS,
    RAG_CLIENT_BASE_BACKOFF_MS: process.env.RAG_CLIENT_BASE_BACKOFF_MS,
  };

  function makeQuery(): RagQueryRequest {
    return {
      requestId: 'req-e2e-217',
      conversationId: randomUUID(),
      messageId: randomUUID(),
      question: 'Quand ont lieu les partiels ?',
      spaceIds: [randomUUID()],
      language: 'fr',
      accessFilter: {
        userId: randomUUID(),
        schoolIds: [randomUUID()],
        roleNames: ['student'],
        groupIds: [],
        allowAllSchools: false,
      },
    };
  }

  beforeAll(async () => {
    server = createServer((req, res) => {
      observedHeaders.push({
        auth: req.headers.authorization,
        reqId: req.headers['x-request-id'] as string | undefined,
        version: req.headers['x-orvia-contract-version'] as string | undefined,
        url: req.url,
      });

      if (req.headers.authorization !== `Bearer ${serviceToken}`) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            contractVersion: '1.0',
            errorCode: 'RAG_UNAUTHORIZED',
            message: 'Unauthorized service caller',
            retryable: false,
          }),
        );
        return;
      }

      if (simulateOutage) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            contractVersion: '1.0',
            errorCode: 'RAG_STORE_UNAVAILABLE',
            message: 'Simulated RAG outage',
            retryable: true,
          }),
        );
        return;
      }

      if (req.url === '/internal/v1/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'ok',
            service: 'orvia-rag',
            version: '0.1.0',
            environment: 'test',
            api_prefix: '/internal/v1',
            contract_version: '1.0',
          }),
        );
        return;
      }

      if (req.url === '/internal/v1/query' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as RagQueryRequest;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              contractVersion: '1.0',
              requestId: parsed.requestId,
              id: parsed.messageId,
              conversationId: parsed.conversationId,
              role: 'assistant',
              content: 'Les partiels ont lieu en décembre [1].',
              modelUsed: 'deepseek-v4-flash',
              status: 'done',
              notEnoughEvidence: false,
              citations: [
                {
                  id: randomUUID(),
                  marker: 1,
                  documentId: randomUUID(),
                  versionId: randomUUID(),
                  documentName: 'Calendrier.pdf',
                  versionNumber: 1,
                  pageOrImageId: 'page-1',
                  excerpt: 'Partiels du 12 au 20 décembre.',
                  available: true,
                },
              ],
              createdAt: '2026-12-07T00:00:00.000Z',
              updatedAt: '2026-12-07T00:00:01.000Z',
            }),
          );
        });
        return;
      }

      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ contractVersion: '1.0', errorCode: 'RAG_DOCUMENT_NOT_FOUND', message: 'Not found' }));
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as AddressInfo;
    ragBaseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
    process.env.RAG_PROVIDER = envBackup.RAG_PROVIDER;
    process.env.RAG_URL = envBackup.RAG_URL;
    process.env.RAG_SERVICE_TOKEN = envBackup.RAG_SERVICE_TOKEN;
    process.env.RAG_CIRCUIT_BREAKER_FAILURE_THRESHOLD = envBackup.RAG_CIRCUIT_BREAKER_FAILURE_THRESHOLD;
    process.env.RAG_CIRCUIT_BREAKER_OPEN_MS = envBackup.RAG_CIRCUIT_BREAKER_OPEN_MS;
    process.env.RAG_CLIENT_BASE_BACKOFF_MS = envBackup.RAG_CLIENT_BASE_BACKOFF_MS;
  });

  it('selects MockRagService under RAG_PROVIDER=mock cleanly', async () => {
    process.env.RAG_PROVIDER = 'mock';
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, load: [ragConfig] }), RagClientModule],
    }).compile();

    const ragService = moduleRef.get<RagService>(RAG_SERVICE);
    expect(ragService.providerName).toBe('mock');
    const answer = await ragService.query(makeQuery());
    expect(answer.modelUsed).toBe('mock-rag-v1');
    expect(answer.status).toBe('done');
    await moduleRef.close();
  });

  it('selects HttpRagClient under RAG_PROVIDER=real, propagates headers, and handles outage cleanly', async () => {
    observedHeaders.length = 0;
    simulateOutage = false;
    process.env.RAG_PROVIDER = 'real';
    process.env.RAG_URL = ragBaseUrl;
    process.env.RAG_SERVICE_TOKEN = serviceToken;
    process.env.RAG_CIRCUIT_BREAKER_FAILURE_THRESHOLD = '2';
    process.env.RAG_CIRCUIT_BREAKER_OPEN_MS = '10000';
    process.env.RAG_CLIENT_BASE_BACKOFF_MS = '10';

    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, load: [ragConfig] }), RagClientModule],
    }).compile();

    const ragService = moduleRef.get<RagService>(RAG_SERVICE);
    expect(ragService.providerName).toBe('real');

    const health = await ragService.checkHealth('req-e2e-hb');
    expect(health.status).toBe('ok');

    const answer = await ragService.query(makeQuery());
    expect(answer.modelUsed).toBe('deepseek-v4-flash');
    expect(answer.citations).toHaveLength(1);
    expect(observedHeaders.some((h) => h.auth === `Bearer ${serviceToken}` && h.reqId === 'req-e2e-217')).toBe(true);

    // Outage triggers clean contract error and opens circuit breaker without hanging.
    simulateOutage = true;
    await expect(ragService.query(makeQuery())).rejects.toMatchObject({ errorCode: 'RAG_STORE_UNAVAILABLE' });
    await expect(ragService.query(makeQuery())).rejects.toMatchObject({ errorCode: 'RAG_STORE_UNAVAILABLE' });

    const beforeOpenCount = observedHeaders.length;
    await expect(ragService.query(makeQuery())).rejects.toMatchObject({ errorCode: 'RAG_STORE_UNAVAILABLE' });
    expect(observedHeaders.length).toBe(beforeOpenCount);

    await moduleRef.close();
  });
});
