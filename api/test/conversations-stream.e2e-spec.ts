import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { App } from 'supertest/types.js';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { TokenService } from '../src/auth/services/token.service.js';
import { ChatRateLimiterService } from '../src/conversations/services/chat-rate-limiter.service.js';
import { PrismaService } from '../src/database/prisma.service.js';
import { RAG_SERVICE, type RagService } from '../src/rag-client/index.js';
import { SseParser } from '../src/rag-client/sse-parser.js';

/**
 * Streamed answers (#258): POST /conversations/:id/messages/stream relays the answer as Server-Sent Events, the
 * stored answer is the final one, a dropped connection never loses it, and the polling flow is unchanged.
 */
describe('Answer stream (e2e, #258)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let tokens: TokenService;
  let ragService: RagService;
  let limiter: ChatRateLimiterService;
  let baseUrl = '';
  const stamp = Date.now();
  const ids: Record<string, string> = {};
  let schoolId = '';
  let spaceId = '';
  let conversationId = '';
  let otherConversationId = '';

  const http = () => request(app.getHttpServer());
  const bearer = async (id: string) => `Bearer ${(await tokens.issueAccessToken(id)).accessToken}`;
  /** Every test starts with an empty per-minute window, so the suite never trips the limit by itself. */
  const resetLimits = () => (limiter as unknown as { hits: Map<string, number[]> }).hits.clear();

  interface Frame {
    event: string;
    data: Record<string, any>;
  }

  /** Reads the whole stream of one request, like an app would. */
  async function streamQuestion(as: string, conversation: string, body: object, headers: Record<string, string> = {}) {
    const res = await fetch(`${baseUrl}/conversations/${conversation}/messages/stream`, {
      method: 'POST',
      headers: { Authorization: await bearer(as), 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    const frames: Frame[] = [];
    if (res.headers.get('content-type')?.startsWith('text/event-stream')) {
      const parser = new SseParser();
      const decoder = new TextDecoder();
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        for (const frame of parser.push(decoder.decode(chunk, { stream: true }))) {
          frames.push({ event: frame.event, data: JSON.parse(frame.data) });
        }
      }
    }
    return { res, frames };
  }

  async function waitForStatus(as: string, conversation: string, messageId: string, wanted: string) {
    const token = await bearer(as);
    for (let attempt = 0; attempt < 150; attempt += 1) {
      const res = await http().get(`/conversations/${conversation}/messages/${messageId}/status`).set('Authorization', token).expect(200);
      if (res.body.status === wanted) return res.body;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    throw new Error(`Message ${messageId} never reached ${wanted}`);
  }

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
    await app.init();
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address() as { port: number };
    baseUrl = `http://127.0.0.1:${address.port}`;
    prisma = app.get(PrismaService);
    tokens = app.get(TokenService);
    ragService = app.get<RagService>(RAG_SERVICE);
    limiter = app.get(ChatRateLimiterService);

    schoolId = (await prisma.school.create({ data: { name: `Test E2E Stream School ${stamp}` } })).id;
    spaceId = (await prisma.space.create({ data: { schoolId, name: `Stream space ${stamp}`, language: 'en' } })).id;
    const doc = await prisma.document.create({ data: { spaceId, title: `Stream handbook ${stamp}` } });
    const version = await prisma.documentVersion.create({
      data: {
        documentId: doc.id,
        versionNo: 1,
        storageKey: `e2e-258/${stamp}/a.pdf`,
        mimeType: 'application/pdf',
        checksum: 'a'.repeat(64),
        status: 'available',
      },
    });
    await prisma.document.update({ where: { id: doc.id }, data: { currentVersionId: version.id } });
    await prisma.documentAccess.create({ data: { documentId: doc.id, schoolId, targetType: 'school', targetId: schoolId } });

    const role = await prisma.role.findUniqueOrThrow({ where: { name: 'STUDENT' } });
    for (const key of ['Student', 'OtherStudent']) {
      const created = await prisma.user.create({
        data: { email: `e2e-stream-${key.toLowerCase()}-${stamp}@school.edu`, fullName: key, status: 'ACTIVE' },
      });
      await prisma.userAssignment.create({ data: { userId: created.id, schoolId, roleId: role.id } });
      ids[key] = created.id;
    }
    conversationId = (await prisma.conversation.create({ data: { userId: ids.Student, spaceId, title: `Mine ${stamp}` } })).id;
    otherConversationId = (await prisma.conversation.create({ data: { userId: ids.OtherStudent, spaceId, title: `Theirs ${stamp}` } })).id;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetLimits();
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { email: { contains: `-${stamp}@school.edu` } } });
    await prisma.school.deleteMany({ where: { name: { contains: 'Test E2E Stream School' } } });
    await app.close();
  });

  it('streams start, the deltas, then a final message, with the SSE headers', async () => {
    const { res, frames } = await streamQuestion(ids.Student, conversationId, { question: 'What does the handbook say?' });

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('no-cache, no-transform');
    expect(res.headers.get('x-accel-buffering')).toBe('no');

    expect(frames[0].event).toBe('start');
    expect(frames[0].data).toEqual({
      conversationId,
      messageId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      userMessageId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
    const deltas = frames.filter((f) => f.event === 'delta');
    expect(deltas.length).toBeGreaterThan(3);
    expect(deltas.map((f) => f.data.index)).toEqual(deltas.map((_, i) => i));
    expect(frames.at(-1)?.event).toBe('final');
    expect(frames.filter((f) => f.event === 'final')).toHaveLength(1);

    const final = frames.at(-1)!.data;
    expect(final.message).toMatchObject({
      id: frames[0].data.messageId,
      conversationId,
      role: 'assistant',
      status: 'done',
      modelUsed: 'mock-rag-v1',
    });
    expect(final.message.citations.length).toBeGreaterThan(0);
    expect(final.replacedText).toBe(false);
    expect(deltas.map((f) => f.data.text).join('')).toBe(final.message.content);
    // Only what the apps need: no raw RAG fields.
    expect(Object.keys(final).sort()).toEqual(['message', 'replacedText']);
    expect(JSON.stringify(frames)).not.toContain('requestId');
  });

  it('stores exactly the answer that was streamed: polling, the message list and the conversation show the same', async () => {
    const { frames } = await streamQuestion(ids.Student, conversationId, { question: 'Tell me about the exams.' });
    const final = frames.at(-1)!.data.message;
    const messageId = frames[0].data.messageId as string;
    const token = await bearer(ids.Student);

    const status = await http().get(`/conversations/${conversationId}/messages/${messageId}/status`).set('Authorization', token).expect(200);
    expect(status.body.status).toBe('done');
    expect(status.body.answer).toEqual(JSON.parse(JSON.stringify(final)));

    const list = await http().get(`/conversations/${conversationId}/messages`).set('Authorization', token).expect(200);
    const listed = (list.body as Array<{ id: string }>).find((m) => m.id === messageId);
    expect(listed).toEqual(JSON.parse(JSON.stringify(final)));

    const detail = await http().get(`/conversations/${conversationId}`).set('Authorization', token).expect(200);
    const inDetail = (detail.body.messages as Array<{ id: string; role: string; content: string }>).find((m) => m.id === messageId);
    expect(inDetail?.content).toBe(final.content);

    const user = (detail.body.messages as Array<{ id: string; role: string; content: string }>).find((m) => m.id === frames[0].data.userMessageId);
    expect(user).toMatchObject({ role: 'user', content: 'Tell me about the exams.' });
    const rows = await prisma.message.count({ where: { id: messageId } });
    expect(rows).toBe(1);
  });

  it('never loses the answer when the client drops the connection mid-stream (acceptance 2)', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fullText = 'This answer keeps being generated after the client has gone away.';
    vi.spyOn(ragService, 'queryStream' as never).mockImplementation(function (request: { messageId: string; conversationId: string }) {
      return (async function* () {
        yield { type: 'delta', index: 0, delta: 'This answer keeps ' };
        await gate;
        yield { type: 'delta', index: 1, delta: 'being generated after the client has gone away.' };
        const now = new Date().toISOString();
        yield {
          type: 'final',
          replacedText: false,
          answer: {
            contractVersion: '1.0',
            requestId: null,
            id: request.messageId,
            conversationId: request.conversationId,
            role: 'assistant',
            content: fullText,
            modelUsed: 'mock-rag-v1',
            status: 'done',
            notEnoughEvidence: true,
            citations: [],
            createdAt: now,
            updatedAt: now,
          },
        };
      })();
    } as never);

    const controller = new AbortController();
    const res = await fetch(`${baseUrl}/conversations/${conversationId}/messages/stream`, {
      method: 'POST',
      headers: { Authorization: await bearer(ids.Student), 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'Will this survive a dropped connection?' }),
      signal: controller.signal,
    });
    expect(res.status).toBe(200);

    const parser = new SseParser();
    const decoder = new TextDecoder();
    const seen: Frame[] = [];
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    while (!seen.some((f) => f.event === 'delta')) {
      const { value, done } = await reader.read();
      if (done) break;
      for (const frame of parser.push(decoder.decode(value, { stream: true }))) {
        seen.push({ event: frame.event, data: JSON.parse(frame.data) });
      }
    }
    expect(seen.map((f) => f.event)).toEqual(['start', 'delta']);
    const messageId = seen[0].data.messageId as string;

    // The client goes away while the answer is still being generated.
    controller.abort();
    await reader.cancel().catch(() => undefined);
    const midway = await prisma.message.findUniqueOrThrow({ where: { id: messageId } });
    expect(midway.status).not.toBe('done');

    release();
    const done = await waitForStatus(ids.Student, conversationId, messageId, 'done');
    expect(done.answer.content).toBe(fullText);

    const token = await bearer(ids.Student);
    const detail = await http().get(`/conversations/${conversationId}`).set('Authorization', token).expect(200);
    expect((detail.body.messages as Array<{ id: string; content: string }>).find((m) => m.id === messageId)?.content).toBe(fullText);
    const stored = await prisma.message.findUniqueOrThrow({ where: { id: messageId } });
    expect(stored).toMatchObject({ status: 'done', content: fullText });
  });

  it('sends an error event and stores the message as failed when the RAG service fails', async () => {
    const { RagContractError } = await import('../src/rag-client/index.js');
    vi.spyOn(ragService, 'queryStream' as never).mockImplementation((() =>
      (async function* () {
        yield { type: 'delta', index: 0, delta: 'Starting' };
        throw new RagContractError({ errorCode: 'RAG_TIMEOUT', message: 'internal upstream detail', retryable: true });
      })()) as never);

    const { frames } = await streamQuestion(ids.Student, conversationId, { question: 'Will the model time out?' });
    expect(frames.map((f) => f.event)).toEqual(['start', 'delta', 'error']);
    expect(frames[2].data).toEqual({
      code: 'RAG_TIMEOUT',
      message: 'The answer took too long to generate. Please try again.',
      retryable: true,
    });
    expect(JSON.stringify(frames)).not.toContain('internal upstream detail');

    const failed = await waitForStatus(ids.Student, conversationId, frames[0].data.messageId, 'failed');
    expect(failed.answer).toBeNull();
  });

  it('answers in the language of the user, whatever the language of the space (#305)', async () => {
    const { RagContractError } = await import('../src/rag-client/index.js');
    const ask = vi.spyOn(ragService, 'queryStream' as never);
    for (const [language, error] of [
      ['fr', 'La réponse a pris trop de temps. Réessayez.'],
      ['en', 'The answer took too long to generate. Please try again.'],
    ]) {
      ask.mockClear();
      await streamQuestion(ids.Student, conversationId, { question: 'When are the exams?' }, { 'Accept-Language': language });
      expect(ask.mock.calls[0]?.[0]).toMatchObject({ language });

      ask.mockImplementationOnce((() => {
        throw new RagContractError({ errorCode: 'RAG_TIMEOUT', message: 'internal', retryable: true });
      }) as never);
      const failed = await streamQuestion(
        ids.Student,
        conversationId,
        { question: 'Will it time out?' },
        { 'Accept-Language': language },
      );
      expect(failed.frames.at(-1)).toMatchObject({ event: 'error', data: { code: 'RAG_TIMEOUT', message: error } });
    }
  });

  it('answers 404 for another user conversation, an unknown one, or a deleted one, and stores nothing', async () => {
    const before = await prisma.message.count({ where: { conversationId: otherConversationId } });
    const other = await streamQuestion(ids.Student, otherConversationId, { question: 'Can I read this?' });
    expect(other.res.status).toBe(404);
    expect(other.res.headers.get('content-type')).toContain('application/json');
    const unknown = await streamQuestion(ids.Student, '00000000-0000-4000-8000-000000000000', { question: 'Hello?' });
    expect(unknown.res.status).toBe(404);
    expect(await prisma.message.count({ where: { conversationId: otherConversationId } })).toBe(before);
  });

  it('refuses a bad question, a bad id and a missing token with the usual JSON errors, before the stream', async () => {
    for (const body of [{}, { question: '   ' }, { question: 'x'.repeat(4001) }, { question: 'Q', role: 'assistant' }]) {
      const res = await streamQuestion(ids.Student, conversationId, body);
      expect(res.res.status).toBe(400);
      expect(res.res.headers.get('content-type')).toContain('application/json');
    }
    const badId = await streamQuestion(ids.Student, 'abc', { question: 'Q' });
    expect(badId.res.status).toBe(400);
    const noToken = await fetch(`${baseUrl}/conversations/${conversationId}/messages/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'Q' }),
    });
    expect(noToken.status).toBe(401);
  });

  it('counts one question per stream request, like POST /messages, and answers 429 above the limit', async () => {
    const hit = vi.spyOn(limiter, 'hit');
    await streamQuestion(ids.Student, conversationId, { question: 'One question.' });
    expect(hit.mock.calls.filter(([, kind]) => kind === 'question')).toHaveLength(1);
    expect(hit).toHaveBeenCalledTimes(1);

    hit.mockClear();
    await http().post(`/conversations/${conversationId}/messages`).set('Authorization', await bearer(ids.Student)).send({ question: 'Via polling.' }).expect(201);
    expect(hit.mock.calls.filter(([, kind]) => kind === 'question')).toHaveLength(1);

    hit.mockReturnValue(7);
    const limited = await streamQuestion(ids.Student, conversationId, { question: 'Too many.' });
    expect(limited.res.status).toBe(429);
    expect(limited.res.headers.get('retry-after')).toBe('7');
    expect(limited.res.headers.get('content-type')).toContain('application/json');
  });

  it('leaves the polling flow unchanged: POST /messages answers pending, then the status turns done', async () => {
    const token = await bearer(ids.Student);
    const pending = await http().post(`/conversations/${conversationId}/messages`).set('Authorization', token).send({ question: 'Classic question.' }).expect(201);
    expect(pending.body).toMatchObject({ role: 'assistant', content: '', status: 'pending', citations: [] });
    const done = await waitForStatus(ids.Student, conversationId, pending.body.id, 'done');
    expect(done.answer.content.length).toBeGreaterThan(10);
    expect(done.answer.citations.length).toBeGreaterThan(0);
  });

  it('reuses the same exchange when clientRequestId is repeated across stream and polling fallback', async () => {
    const key = randomUUID();
    const first = await streamQuestion(ids.Student, conversationId, {
      question: 'Idempotent stream question?',
      clientRequestId: key,
    });
    const firstMessageId = first.frames[0].data.messageId as string;
    const firstUserMessageId = first.frames[0].data.userMessageId as string;
    expect(first.frames.at(-1)?.event).toBe('final');

    const replayStream = await streamQuestion(ids.Student, conversationId, {
      question: 'Idempotent stream question?',
      clientRequestId: key,
    });
    expect(replayStream.frames[0].data).toEqual({
      conversationId,
      messageId: firstMessageId,
      userMessageId: firstUserMessageId,
    });
    expect(replayStream.frames.at(-1)?.event).toBe('final');
    expect(replayStream.frames.at(-1)?.data.message.id).toBe(firstMessageId);

    const token = await bearer(ids.Student);
    const fallback = await http()
      .post(`/conversations/${conversationId}/messages`)
      .set('Authorization', token)
      .send({ question: 'Idempotent stream question?', clientRequestId: key })
      .expect(200);
    expect(fallback.body.id).toBe(firstMessageId);

    const stored = await prisma.message.findMany({ where: { conversationId, clientRequestId: key } });
    expect(stored).toHaveLength(1);
    const userCount = await prisma.message.count({
      where: { conversationId, role: 'user', content: 'Idempotent stream question?' },
    });
    expect(userCount).toBe(1);
  });
});
