import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { expect, it, describe, beforeEach } from 'vitest';
import {
  CONTRACT_ERROR_HTTP_STATUS,
  type ContractErrorCode,
  type RagAnswerResponse,
  type RagIngestAcceptedResponse,
  type RagIngestRequestPayload,
  type RagIngestionJobStatus,
  type RagQueryRequest,
} from './rag-client.types.js';
import { RagContractError } from './rag-contract.error.js';
import {
  extractInlineCitationMarkers,
  sanitizeEchoedQuestionText,
  SUPPORTED_CONTRACT_VERSION,
  validateRagAnswerResponse,
  validateRagIngestRequest,
  validateRagQueryRequest,
} from './rag-contract.validator.js';
import type { RagService } from './rag-service.interface.js';

export type ProviderFaultCode =
  | 'RAG_STORE_UNAVAILABLE'
  | 'RAG_BUDGET_EXCEEDED'
  | 'RAG_TIMEOUT'
  | 'RAG_MODEL_UNAVAILABLE';

export interface RagContractTestHarness {
  getService(): RagService | Promise<RagService>;
  simulateNextProviderError(fault: { errorCode: ProviderFaultCode; message?: string }): void | Promise<void>;
  reset?(): void | Promise<void>;
}

interface ContractSchemaBundle {
  $id: string;
  $schema: string;
  'x-contractVersion': string;
  $defs: Record<string, unknown>;
}

export interface ContractSchemaValidators {
  bundle: ContractSchemaBundle;
  validateQuerySchema: ValidateFunction;
  validateAnswerSchema: ValidateFunction;
  validateIngestSchema: ValidateFunction;
  validateIngestAcceptedSchema: ValidateFunction;
  validateErrorSchema: ValidateFunction;
}

const SCHEMA_PATH = fileURLToPath(
  new URL('../../../rag/schemas/internal-v1.contract.schema.json', import.meta.url),
);

let cachedValidators: ContractSchemaValidators | null = null;

export function getContractSchemaValidators(): ContractSchemaValidators {
  if (cachedValidators) return cachedValidators;
  const bundle = JSON.parse(readFileSync(SCHEMA_PATH, 'utf-8')) as ContractSchemaBundle;
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  (addFormatsModule as unknown as (instance: Ajv2020) => Ajv2020)(ajv);
  ajv.addSchema(bundle, bundle.$id);

  const lookup = (name: string): ValidateFunction => {
    const fn = ajv.getSchema(`${bundle.$id}#/$defs/${name}`);
    if (!fn) throw new Error(`Missing schema definition: ${name}`);
    return fn;
  };

  cachedValidators = {
    bundle,
    validateQuerySchema: lookup('RagQueryRequest'),
    validateAnswerSchema: lookup('RagAnswerResponse'),
    validateIngestSchema: lookup('RagIngestRequest'),
    validateIngestAcceptedSchema: lookup('RagIngestAcceptedResponse'),
    validateErrorSchema: lookup('ContractErrorResponse'),
  };
  return cachedValidators;
}

export function makeValidQueryRequest(overrides: Partial<RagQueryRequest> = {}): RagQueryRequest {
  return {
    contractVersion: SUPPORTED_CONTRACT_VERSION,
    requestId: `req-${randomUUID()}`,
    conversationId: randomUUID(),
    messageId: randomUUID(),
    question: 'Quelles sont les conditions d’inscription ?',
    spaceIds: [randomUUID()],
    language: 'fr',
    accessFilter: {
      userId: randomUUID(),
      schoolIds: [randomUUID()],
      roleNames: ['STUDENT'],
      groupIds: [],
      allowAllSchools: false,
    },
    recentTurns: [],
    rollingSummary: null,
    preferredDocumentIds: [],
    trace: false,
    stream: false,
    ...overrides,
  };
}

export function makeValidIngestRequest(
  overrides: Partial<RagIngestRequestPayload> = {},
): RagIngestRequestPayload {
  return {
    contractVersion: SUPPORTED_CONTRACT_VERSION,
    requestId: `req-ing-${randomUUID()}`,
    action: 'index',
    idempotencyKey: `ingest:${randomUUID()}`,
    schoolId: randomUUID(),
    spaceId: randomUUID(),
    documentId: randomUUID(),
    versionId: randomUUID(),
    versionNo: 1,
    storageKey: `spaces/school-a/${randomUUID()}/guide.pdf`,
    mimeType: 'application/pdf',
    checksum: 'a'.repeat(64),
    languageHint: 'fr',
    accessRules: [{ type: 'school', targetId: randomUUID() }],
    ...overrides,
  };
}

function sendJsonError(
  res: { writeHead: (s: number, h: Record<string, string>) => void; end: (b: string) => void },
  statusCode: number,
  errorCode: ContractErrorCode,
  message: string,
  requestId: string | null,
  retryable = false,
): void {
  res.writeHead(statusCode, {
    'content-type': 'application/json',
    ...(requestId ? { 'x-request-id': requestId } : {}),
  });
  res.end(
    JSON.stringify({
      contractVersion: SUPPORTED_CONTRACT_VERSION,
      errorCode,
      message,
      requestId,
      retryable,
      details: [],
    }),
  );
}

/**
 * Schema-enforcing HTTP stub implementing `/internal/v1/*` against `internal-v1.contract.schema.json` (#218).
 */
export async function startSchemaValidatedRagHttpStub(serviceToken: string): Promise<{
  baseUrl: string;
  armNextFault: (fault: { errorCode: ProviderFaultCode; message?: string }) => void;
  close: () => Promise<void>;
}> {
  const { validateQuerySchema, validateIngestSchema } = getContractSchemaValidators();
  const jobs = new Map<string, RagIngestionJobStatus>();
  let armedFault: { errorCode: ProviderFaultCode; message?: string } | null = null;

  const server: Server = createServer((req, res) => {
    const reqId = (req.headers['x-request-id'] as string | undefined) ?? null;
    if (req.headers.authorization !== `Bearer ${serviceToken}`) {
      sendJsonError(res, 401, 'RAG_UNAUTHORIZED', 'Invalid service token', reqId, false);
      return;
    }

    const versionHeader = req.headers['x-orvia-contract-version'];
    if (typeof versionHeader === 'string' && versionHeader.trim() !== SUPPORTED_CONTRACT_VERSION) {
      sendJsonError(
        res,
        400,
        'CONTRACT_UNSUPPORTED_VERSION',
        `Unsupported contract header '${versionHeader}'`,
        reqId,
        false,
      );
      return;
    }

    if (armedFault) {
      const fault = armedFault;
      armedFault = null;
      sendJsonError(
        res,
        CONTRACT_ERROR_HTTP_STATUS[fault.errorCode],
        fault.errorCode,
        fault.message ?? `Upstream failure (${fault.errorCode})`,
        reqId,
        true,
      );
      return;
    }

    const url = req.url ?? '/';
    if (url === '/internal/v1/health' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          status: 'ok',
          service: 'orvia-rag-http-contract-stub',
          version: '1.0.0',
          environment: 'test',
          api_prefix: '/internal/v1',
          contract_version: SUPPORTED_CONTRACT_VERSION,
          request_id: reqId,
        }),
      );
      return;
    }

    if (url === '/internal/v1/metrics' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          service: 'orvia-rag-http-contract-stub',
          version: '1.0.0',
          environment: 'test',
          contract_version: SUPPORTED_CONTRACT_VERSION,
          request_id: reqId,
          cache_enabled: true,
          caches: {},
        }),
      );
      return;
    }

    if (url.startsWith('/internal/v1/ingest/jobs/') && req.method === 'GET') {
      const jobId = decodeURIComponent(url.replace('/internal/v1/ingest/jobs/', ''));
      const found = jobs.get(jobId);
      if (!found) {
        sendJsonError(res, 404, 'RAG_DOCUMENT_NOT_FOUND', `Job '${jobId}' not found`, reqId, false);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ...found, requestId: reqId }));
      return;
    }

    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      } catch {
        sendJsonError(res, 400, 'CONTRACT_VALIDATION_ERROR', 'Malformed JSON body', reqId, false);
        return;
      }

      if (body.contractVersion !== undefined && body.contractVersion !== SUPPORTED_CONTRACT_VERSION) {
        const versionLabel =
          typeof body.contractVersion === 'string' ? body.contractVersion : JSON.stringify(body.contractVersion);
        sendJsonError(
          res,
          400,
          'CONTRACT_UNSUPPORTED_VERSION',
          `Unsupported contractVersion '${versionLabel}'`,
          reqId,
          false,
        );
        return;
      }

      if (url === '/internal/v1/query' && req.method === 'POST') {
        const qPayload = body as unknown as RagQueryRequest;
        try {
          validateRagQueryRequest(qPayload, reqId);
        } catch (err) {
          if (err instanceof RagContractError) {
            sendJsonError(res, err.getStatus(), err.errorCode, err.message, reqId, false);
            return;
          }
          throw err;
        }
        if (!validateQuerySchema(body)) {
          sendJsonError(
            res,
            400,
            'CONTRACT_VALIDATION_ERROR',
            validateQuerySchema.errors?.[0]?.message ?? 'Invalid RagQueryRequest',
            reqId,
            false,
          );
          return;
        }

        const q = body as unknown as RagQueryRequest;
        const now = new Date().toISOString();
        const refuse =
          q.spaceIds.length === 0 ||
          /(?:not enough evidence|insufficient evidence|impossible de repondre|hors corpus|unanswerable)/i.test(
            q.question,
          );

        if (refuse) {
          const answer: RagAnswerResponse = {
            contractVersion: SUPPORTED_CONTRACT_VERSION,
            requestId: reqId,
            id: q.messageId,
            conversationId: q.conversationId,
            role: 'assistant',
            content:
              q.language === 'en'
                ? 'Not enough evidence was found in the authorized documents.'
                : 'Les documents autorisés ne contiennent pas assez de preuves.',
            modelUsed: 'deepseek-chat',
            status: 'done',
            notEnoughEvidence: true,
            citations: [],
            metrics: {
              modelUsed: 'deepseek-chat',
              latencyTotalMs: 25,
              retrievalMs: 12,
              rerankMs: 0,
              generationMs: 13,
              tokensIn: 48,
              tokensOut: 16,
              cost: 0.000012,
              chunksRetrieved: 0,
              chunksUsed: 0,
              citationsValid: 0,
              citationsInvalid: 0,
              insufficientEvidence: true,
              status: 'success',
            },
            createdAt: now,
            updatedAt: now,
          };
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(answer));
          return;
        }

        const safeSnippet = sanitizeEchoedQuestionText(q.question.trim());
        const answer: RagAnswerResponse = {
          contractVersion: SUPPORTED_CONTRACT_VERSION,
          requestId: reqId,
          id: q.messageId,
          conversationId: q.conversationId,
          role: 'assistant',
          content:
            q.language === 'en'
              ? `According to the indexed handbook [1], "${safeSnippet}" is regulated in section 1.`
              : `Selon le règlement indexé [1], « ${safeSnippet} » est défini au chapitre 1.`,
          modelUsed: 'deepseek-chat',
          status: 'done',
          notEnoughEvidence: false,
          citations: [
            {
              id: randomUUID(),
              marker: 1,
              documentId: (q.preferredDocumentIds?.[0] ?? randomUUID()).toLowerCase(),
              versionId: randomUUID(),
              documentName: q.language === 'en' ? 'Handbook.pdf' : 'Reglement_Interieur.pdf',
              versionNumber: 1,
              pageOrImageId: 'page-1',
              excerpt: 'Extrait officiel vérifié du règlement intérieur.',
              zone: { x: 0.08, y: 0.12, width: 0.8, height: 0.1 },
              available: true,
            },
          ],
          metrics: {
            modelUsed: 'deepseek-chat',
            latencyTotalMs: 180,
            retrievalMs: 22,
            rerankMs: 30,
            generationMs: 128,
            tokensIn: 240,
            tokensOut: 42,
            cost: 0.00005,
            chunksRetrieved: 5,
            chunksUsed: 1,
            citationsValid: 1,
            citationsInvalid: 0,
            insufficientEvidence: false,
            status: 'success',
          },
          createdAt: now,
          updatedAt: now,
        };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(answer));
        return;
      }

      if (url === '/internal/v1/ingest' && req.method === 'POST') {
        const ing = body as unknown as RagIngestRequestPayload;
        try {
          validateRagIngestRequest(ing, reqId);
        } catch (err) {
          if (err instanceof RagContractError) {
            sendJsonError(res, err.getStatus(), err.errorCode, err.message, reqId, false);
            return;
          }
          throw err;
        }
        if (!validateIngestSchema(body)) {
          sendJsonError(
            res,
            400,
            'CONTRACT_VALIDATION_ERROR',
            validateIngestSchema.errors?.[0]?.message ?? 'Invalid RagIngestRequest',
            reqId,
            false,
          );
          return;
        }
        const now = new Date().toISOString();
        const existing = Array.from(jobs.values()).find((j) => j.idempotencyKey === ing.idempotencyKey);
        if (existing) {
          const dedup: RagIngestAcceptedResponse = {
            contractVersion: SUPPORTED_CONTRACT_VERSION,
            requestId: reqId,
            jobId: existing.jobId,
            documentId: existing.documentId,
            versionId: existing.versionId,
            status: 'pending',
            deduplicated: true,
            acceptedAt: existing.createdAt,
          };
          res.writeHead(202, { 'content-type': 'application/json' });
          res.end(JSON.stringify(dedup));
          return;
        }

        const jobId = randomUUID();
        jobs.set(jobId, {
          contractVersion: SUPPORTED_CONTRACT_VERSION,
          requestId: reqId,
          jobId,
          idempotencyKey: ing.idempotencyKey,
          action: ing.action,
          documentId: ing.documentId,
          versionId: ing.versionId,
          schoolId: ing.schoolId,
          spaceId: ing.spaceId,
          collectionId: 'orvia_chunks_v1',
          status: 'pending',
          attemptCount: 0,
          maxAttempts: 3,
          pageCount: 0,
          chunkCount: 0,
          stageTimingsMs: {},
          createdAt: now,
          updatedAt: now,
        });
        const accepted: RagIngestAcceptedResponse = {
          contractVersion: SUPPORTED_CONTRACT_VERSION,
          requestId: reqId,
          jobId,
          documentId: ing.documentId,
          versionId: ing.versionId,
          status: 'pending',
          deduplicated: false,
          acceptedAt: now,
        };
        res.writeHead(202, { 'content-type': 'application/json' });
        res.end(JSON.stringify(accepted));
        return;
      }

      sendJsonError(res, 404, 'RAG_DOCUMENT_NOT_FOUND', 'Route not found', reqId, false);
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    armNextFault: (fault) => {
      armedFault = fault;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

/**
 * Shared boundary contract suite that BOTH `MockRagService` and the real RAG service must pass (#218).
 */
export function registerRagServiceContractTests(
  suiteName: string,
  createHarness: () => RagContractTestHarness,
): void {
  const { validateAnswerSchema, validateIngestAcceptedSchema } = getContractSchemaValidators();

  describe(`Shared RAG Boundary Contract Suite: ${suiteName} (#218)`, () => {
    const harness = createHarness();

    beforeEach(async () => {
      await harness.reset?.();
    });

    it('1. returns a schema-valid grounded answer where every inline [k] marker maps to a returned citation', async () => {
      const service = await harness.getService();
      for (const language of ['fr', 'en'] as const) {
        const req = makeValidQueryRequest({
          language,
          question:
            language === 'fr'
              ? 'Quel est le délai de convocation après trois absences ?'
              : 'What is the attendance policy for tardiness?',
        });
        const answer = await service.query(req);

        expect(validateAnswerSchema(answer), JSON.stringify(validateAnswerSchema.errors)).toBe(true);
        expect(() => validateRagAnswerResponse(answer, req.requestId ?? null)).not.toThrow();
        expect(answer.contractVersion).toBe('1.0');
        expect(answer.conversationId).toBe(req.conversationId);
        expect(answer.status).toBe('done');
        expect(answer.notEnoughEvidence).toBe(false);
        expect(answer.citations.length).toBeGreaterThanOrEqual(1);

        // Core #218 invariant: every inline [k] marker in content exists cleanly in citations.
        const markersInText = extractInlineCitationMarkers(answer.content);
        const citationMarkers = answer.citations.map((c) => c.marker);
        expect(markersInText.length).toBeGreaterThanOrEqual(1);
        for (const marker of markersInText) {
          expect(citationMarkers).toContain(marker);
        }
        for (const cit of answer.citations) {
          if (cit.zone) {
            expect(cit.zone.x).toBeGreaterThanOrEqual(0);
            expect(cit.zone.y).toBeGreaterThanOrEqual(0);
            expect(cit.zone.x + cit.zone.width).toBeLessThanOrEqual(1 + 1e-9);
            expect(cit.zone.y + cit.zone.height).toBeLessThanOrEqual(1 + 1e-9);
          }
        }
      }
    });

    it('2. does not emit dangling citation markers when the user question contains bracketed numbers like [2]', async () => {
      const service = await harness.getService();
      const req = makeValidQueryRequest({
        language: 'en',
        question: 'Please explain rule [2] and clause [99] carefully.',
      });
      const answer = await service.query(req);
      expect(validateAnswerSchema(answer), JSON.stringify(validateAnswerSchema.errors)).toBe(true);

      const citationMarkers = new Set(answer.citations.map((c) => c.marker));
      for (const marker of extractInlineCitationMarkers(answer.content)) {
        expect(citationMarkers.has(marker)).toBe(true);
      }
    });

    it('3. returns schema-valid insufficient evidence with empty citations and zero inline markers', async () => {
      const service = await harness.getService();
      for (const override of [
        { spaceIds: [] },
        { question: 'This topic has insufficient evidence in the corpus.' },
      ]) {
        const req = makeValidQueryRequest(override);
        const answer = await service.query(req);

        expect(validateAnswerSchema(answer), JSON.stringify(validateAnswerSchema.errors)).toBe(true);
        expect(() => validateRagAnswerResponse(answer, req.requestId ?? null)).not.toThrow();
        expect(answer.status).toBe('done');
        expect(answer.notEnoughEvidence).toBe(true);
        expect(answer.citations).toEqual([]);
        expect(extractInlineCitationMarkers(answer.content)).toEqual([]);
        expect(answer.content.trim().length).toBeGreaterThan(0);
        if (answer.metrics) {
          expect(answer.metrics.insufficientEvidence).toBe(true);
        }
      }
    });

    it.each<ProviderFaultCode>([
      'RAG_STORE_UNAVAILABLE',
      'RAG_BUDGET_EXCEEDED',
      'RAG_TIMEOUT',
      'RAG_MODEL_UNAVAILABLE',
    ])('4. maps provider error %s into secret-redacted RagContractError with requestId', async (faultCode) => {
      const service = await harness.getService();
      await harness.simulateNextProviderError({
        errorCode: faultCode,
        message: `Failure for ${faultCode} with Bearer secret-leak-token-999`,
      });

      const req = makeValidQueryRequest({ requestId: `req-err-${faultCode.toLowerCase()}` });
      try {
        await service.query(req);
        throw new Error(`Expected ${faultCode} rejection`);
      } catch (err) {
        expect(err).toBeInstanceOf(RagContractError);
        const contractErr = err as RagContractError;
        expect(contractErr.errorCode).toBe(faultCode);
        expect(contractErr.getStatus()).toBe(CONTRACT_ERROR_HTTP_STATUS[faultCode]);
        expect(contractErr.retryable).toBe(true);
        expect(contractErr.requestId).toBe(req.requestId);
        expect(contractErr.message).not.toContain('secret-leak-token-999');
      }
    });

    it('5. rejects omitted or empty accessFilter with 400 RAG_ACCESS_FILTER_REQUIRED', async () => {
      const service = await harness.getService();

      const emptyScopeQuery = makeValidQueryRequest({
        accessFilter: {
          userId: randomUUID(),
          schoolIds: [],
          roleNames: [],
          groupIds: [],
          allowAllSchools: false,
        },
      });
      await expect(service.query(emptyScopeQuery)).rejects.toMatchObject({
        errorCode: 'RAG_ACCESS_FILTER_REQUIRED',
      });

      const omittedAclQuery = { ...makeValidQueryRequest() } as unknown as Record<string, unknown>;
      delete omittedAclQuery.accessFilter;
      await expect(service.query(omittedAclQuery as unknown as RagQueryRequest)).rejects.toMatchObject({
        errorCode: 'RAG_ACCESS_FILTER_REQUIRED',
      });
    });

    it('6. rejects invalid query and ingest payloads with 400 CONTRACT_VALIDATION_ERROR', async () => {
      const service = await harness.getService();
      const dupSpace = randomUUID();

      const invalidQueries: Array<Partial<RagQueryRequest>> = [
        { question: '   ' },
        { question: 'a'.repeat(4001) },
        { spaceIds: [dupSpace, dupSpace] },
        { spaceIds: Array.from({ length: 11 }, () => randomUUID()) },
        { spaceIds: ['not-a-uuid'] },
        { language: 'de' as 'en' },
      ];
      for (const invalid of invalidQueries) {
        await expect(service.query(makeValidQueryRequest(invalid))).rejects.toMatchObject({
          errorCode: 'CONTRACT_VALIDATION_ERROR',
        });
      }

      const invalidIngests: Array<Partial<RagIngestRequestPayload>> = [
        { checksum: 'bad-checksum' },
        { mimeType: 'invalidmime' },
        { storageKey: '../escape.pdf' },
        { versionNo: 0 },
      ];
      for (const invalid of invalidIngests) {
        await expect(service.triggerIngest(makeValidIngestRequest(invalid))).rejects.toMatchObject({
          errorCode: 'CONTRACT_VALIDATION_ERROR',
        });
      }
    });

    it('7. rejects unsupported contractVersion with 400 CONTRACT_UNSUPPORTED_VERSION', async () => {
      const service = await harness.getService();

      await expect(service.query(makeValidQueryRequest({ contractVersion: '2.0' }))).rejects.toMatchObject({
        errorCode: 'CONTRACT_UNSUPPORTED_VERSION',
      });

      await expect(service.triggerIngest(makeValidIngestRequest({ contractVersion: '2.0' }))).rejects.toMatchObject({
        errorCode: 'CONTRACT_UNSUPPORTED_VERSION',
      });
    });

    it('8. maintains ingest idempotency, job inspection, health, and metrics parity', async () => {
      const service = await harness.getService();

      const health = await service.checkHealth('req-health-contract');
      expect(health.status).toBe('ok');
      expect(health.contract_version).toBe('1.0');

      const metrics = await service.getMetrics('req-metrics-contract');
      expect(metrics.contract_version).toBe('1.0');

      const ingReq = makeValidIngestRequest();
      const first = await service.triggerIngest(ingReq);
      expect(validateIngestAcceptedSchema(first), JSON.stringify(validateIngestAcceptedSchema.errors)).toBe(true);
      expect(first.deduplicated).toBe(false);
      expect(first.status).toBe('pending');

      const second = await service.triggerIngest(ingReq);
      expect(validateIngestAcceptedSchema(second), JSON.stringify(validateIngestAcceptedSchema.errors)).toBe(true);
      expect(second.deduplicated).toBe(true);
      expect(second.jobId).toBe(first.jobId);

      const status = await service.getIngestJobStatus(first.jobId, 'req-job-status');
      expect(status.jobId).toBe(first.jobId);
      expect(status.documentId).toBe(ingReq.documentId);

      await expect(service.getIngestJobStatus(randomUUID(), 'req-job-missing')).rejects.toMatchObject({
        errorCode: 'RAG_DOCUMENT_NOT_FOUND',
      });
    });
  });
}
