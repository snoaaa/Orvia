import { Logger } from '@nestjs/common';
import type { NextFunction, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AuthenticatedUser } from '../../auth/types/authenticated-user.js';
import { ConversationsService } from '../../conversations/services/conversations.service.js';
import type { PrismaService } from '../../database/prisma.service.js';
import { ProcessingQueueService } from '../../documents/services/processing-queue.service.js';
import {
  buildStructuredLogRecord,
  getCorrelationHeaders,
  getRequestId,
  redactSensitiveText,
  REQUEST_ID_HEADER,
  RequestIdMiddleware,
  type RequestWithCorrelationId,
  runWithRequestContext,
  sanitizeLogFields,
  sanitizeRequestId,
  summarizeTextForLog,
} from './index.js';

describe('Backend structured logging & request correlation (#220)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('sanitizes incoming X-Request-Id values and replaces unsafe inputs with UUIDs', () => {
    expect(sanitizeRequestId('  req-trace-001.abc_9  ')).toBe('req-trace-001.abc_9');
    for (const unsafe of ['', '   ', 'bad header with spaces', 'line1\r\nline2', 'x'.repeat(129)]) {
      const generated = sanitizeRequestId(unsafe);
      expect(generated).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    }
  });

  it('isolates requestId across concurrent AsyncLocalStorage tasks and correlation headers', async () => {
    const [resA, resB] = await Promise.all([
      runWithRequestContext('req-concurrent-A', async () => {
        await new Promise((r) => setTimeout(r, 10));
        return {
          id: getRequestId(),
          headers: getCorrelationHeaders(),
        };
      }),
      runWithRequestContext('req-concurrent-B', async () => {
        await new Promise((r) => setTimeout(r, 5));
        return {
          id: getRequestId(),
          headers: getCorrelationHeaders(),
        };
      }),
    ]);

    expect(resA).toEqual({
      id: 'req-concurrent-A',
      headers: { [REQUEST_ID_HEADER]: 'req-concurrent-A' },
    });
    expect(resB).toEqual({
      id: 'req-concurrent-B',
      headers: { [REQUEST_ID_HEADER]: 'req-concurrent-B' },
    });
    expect(getRequestId()).toBeNull();
  });

  it('redacts secrets and replaces raw question/document text with SHA-256 and length', () => {
    const rawQuestion = 'Quels sont les frais de scolarite confidentiels ?';
    const rawExcerpt = 'Section 4: Les frais annuels sont fixes par le conseil.';
    const { sha256: qSha, length: qLen } = summarizeTextForLog(rawQuestion);
    const { sha256: eSha, length: eLen } = summarizeTextForLog(rawExcerpt);

    const safeFields = sanitizeLogFields({
      question: rawQuestion,
      excerpt: rawExcerpt,
      accessFilter: {
        userId: 'user-secret',
        schoolIds: ['school-a'],
        roleNames: ['STUDENT'],
        groupIds: ['group-secret'],
      },
      password: 'Password123!',
      token: 'tok-secret-value',
      nested: {
        chunkText: rawExcerpt,
        apiKey: 'secret-api-key-val',
      },
      urlError: 'Failed mysql://app:DbSecretPass@db:3306/wamdp_db Bearer eyJhbGciOi.fake.tok',
    });

    expect(safeFields.question).toBeUndefined();
    expect(safeFields.excerpt).toBeUndefined();
    expect(safeFields.accessFilter).toBeUndefined();
    expect(typeof safeFields.accessFilterSha256).toBe('string');
    expect(JSON.stringify(safeFields)).not.toContain('group-secret');
    expect(JSON.stringify(safeFields)).not.toContain('school-a');
    expect(safeFields.questionSha256).toBe(qSha);
    expect(safeFields.questionLength).toBe(qLen);
    expect(safeFields.excerptSha256).toBe(eSha);
    expect(safeFields.excerptLength).toBe(eLen);
    expect(safeFields.password).toBe('***');
    expect(safeFields.token).toBe('***');
    expect(safeFields.nested).toEqual({
      chunkTextSha256: eSha,
      chunkTextLength: eLen,
      apiKey: '***',
    });
    expect(String(safeFields.urlError)).not.toContain('DbSecretPass');
    expect(String(safeFields.urlError)).not.toContain('eyJhbGciOi');

    const redacted = redactSensitiveText(
      'RAG_SERVICE_TOKEN=abc-999 DEEPSEEK_API_KEY=sk-deepseek123456 err=sk-standalone999 "authorization": "Bearer secret123" X-Api-Key=key999',
    );
    expect(redacted).not.toContain('abc-999');
    expect(redacted).not.toContain('sk-deepseek123456');
    expect(redacted).not.toContain('sk-standalone999');
    expect(redacted).not.toContain('key999');
    expect(redacted).toContain('sk-***');
    expect(redacted).not.toContain('secret123');
  });

  it('propagates requestId from RequestIdMiddleware and emits structured HTTP JSON record', () => {
    const middleware = new RequestIdMiddleware();
    const finishHandlers: Array<() => void> = [];
    const setHeaders = new Map<string, string>();
    const logSpy = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);

    const req = {
      method: 'POST',
      originalUrl: '/conversations/conv-1/messages?trace=1',
      url: '/conversations/conv-1/messages?trace=1',
      header: (name: string) => (name.toLowerCase() === 'x-request-id' ? 'req-mid-123' : undefined),
    } as unknown as RequestWithCorrelationId;

    const res = {
      statusCode: 201,
      setHeader: (name: string, value: string) => {
        setHeaders.set(name, value);
      },
      on: (event: string, cb: () => void) => {
        if (event === 'finish') finishHandlers.push(cb);
      },
    } as unknown as Response;

    let observedInsideNext: string | null = null;
    const next: NextFunction = () => {
      observedInsideNext = getRequestId();
    };

    middleware.use(req, res, next);
    expect(req.requestId).toBe('req-mid-123');
    expect(observedInsideNext).toBe('req-mid-123');
    expect(setHeaders.get(REQUEST_ID_HEADER)).toBe('req-mid-123');

    finishHandlers.forEach((cb) => cb());
    expect(logSpy).toHaveBeenCalledTimes(1);
    const record = buildStructuredLogRecord('log', logSpy.mock.calls[0]?.[0], 'RequestIdMiddleware');
    expect(record.requestId).toBe('req-mid-123');
    expect(record.stage).toBe('http_request');
    expect(record.result).toBe('ok');
    expect(typeof record.durationMs).toBe('number');
    expect(record.path).toBe('/conversations/conv-1/messages');
  });

  it('propagates requestId into ProcessingQueueService async background jobs', async () => {
    const observedRequestIds: Array<string | null> = [];
    const mockPrisma = {
      document: {
        findFirst: vi.fn().mockImplementation(async () => {
          observedRequestIds.push(getRequestId());
          return { id: 'doc-1' };
        }),
      },
      processingJob: {
        update: vi.fn().mockResolvedValue({ id: 'job-obs-1' }),
      },
    };
    const logSpy = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const queueService = new ProcessingQueueService(mockPrisma as unknown as PrismaService);

    runWithRequestContext('req-upload-chain-77', () => {
      queueService.enqueueJob({
        jobId: 'job-obs-1',
        versionId: 'ver-obs-1',
        documentId: 'doc-obs-1',
        spaceId: 'space-obs-1',
        storageKey: 'spaces/s1/docs/d1/v1.pdf',
        mimeType: 'application/pdf',
      });
    });

    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(observedRequestIds).toEqual(['req-upload-chain-77']);
    const events = logSpy.mock.calls.map((call) => buildStructuredLogRecord('log', call[0], 'ProcessingQueueService'));
    expect(events.map((e) => e.stage)).toEqual(['ingestion_enqueue', 'ingestion_queue_dispatch']);
    expect(events.every((e) => e.requestId === 'req-upload-chain-77')).toBe(true);
    expect(events.every((e) => e.result === 'ok')).toBe(true);
  });

  it('logs question fingerprint (hash + length) without raw question text in ConversationsService.askQuestion', async () => {
    const convId = randomUUID();
    const sensitiveQuestion = 'Mot de passe secret de Jean Martin ?';
    const { sha256, length } = summarizeTextForLog(sensitiveQuestion);
    const mockPrisma = {
      conversation: {
        findFirst: vi.fn().mockResolvedValue({ id: convId }),
      },
    };
    const logSpy = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const service = new ConversationsService(mockPrisma as unknown as PrismaService);
    const actor = { id: randomUUID(), email: 'a@b.edu', role: 'STUDENT', assignments: [], schoolIds: [] } as unknown as AuthenticatedUser;

    await runWithRequestContext('req-ask-trace-99', () =>
      service.askQuestion(convId, { question: sensitiveQuestion, spaceIds: [randomUUID()] }, actor),
    );

    expect(logSpy).toHaveBeenCalledTimes(1);
    const record = buildStructuredLogRecord('log', logSpy.mock.calls[0]?.[0], 'ConversationsService');
    const serialized = JSON.stringify(record);
    expect(record.requestId).toBe('req-ask-trace-99');
    expect(record.stage).toBe('question_ask');
    expect(record.result).toBe('ok');
    expect(record.questionSha256).toBe(sha256);
    expect(record.questionLength).toBe(length);
    expect(serialized).not.toContain('Jean Martin');
    expect(serialized).not.toContain(sensitiveQuestion);
  });
});
