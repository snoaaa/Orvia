import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types.js';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { TokenService } from '../src/auth/services/token.service.js';
import { PrismaService } from '../src/database/prisma.service.js';
import { RAG_SERVICE, type RagAnswerResponse, type RagQueryRequest, type RagService } from '../src/rag-client/index.js';

/**
 * Rolling conversation summary (#251): the summary the RAG service refreshes is stored on the conversation, sent with
 * the next question of the same conversation, left alone when an answer has none, and never returned to clients.
 */
describe('Rolling summary (e2e, #251)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let tokens: TokenService;
  let ragService: RagService;
  const stamp = Date.now();
  const ids: Record<string, string> = {};
  let schoolId = '';
  let spaceId = '';
  let conversationId = '';
  let otherConversationId = '';

  /** What the fake RAG service answers next, and every request it received. */
  let nextParameters: Record<string, unknown> | null = null;
  const received: RagQueryRequest[] = [];

  const http = () => request(app.getHttpServer());
  const bearer = async (id: string) => `Bearer ${(await tokens.issueAccessToken(id)).accessToken}`;
  const storedSummary = async (id = conversationId) =>
    (await prisma.conversation.findUniqueOrThrow({ where: { id } })).rollingSummary;

  async function askAndWait(as: string, conversation: string, question: string) {
    const token = await bearer(as);
    const res = await http().post(`/conversations/${conversation}/messages`).set('Authorization', token).send({ question }).expect(201);
    const messageId = res.body.id as string;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const status = await http().get(`/conversations/${conversation}/messages/${messageId}/status`).set('Authorization', token).expect(200);
      if (status.body.status === 'done' && status.body.answer) return status.body as { answer: { parameters: unknown } };
      if (status.body.status === 'failed') throw new Error(`Message ${messageId} failed`);
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    throw new Error(`Timed out waiting for message ${messageId}`);
  }

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
    await app.init();
    prisma = app.get(PrismaService);
    tokens = app.get(TokenService);
    ragService = app.get<RagService>(RAG_SERVICE);

    schoolId = (await prisma.school.create({ data: { name: `Test E2E Summary School ${stamp}` } })).id;
    spaceId = (await prisma.space.create({ data: { schoolId, name: `Summary space ${stamp}`, language: 'en' } })).id;
    const doc = await prisma.document.create({ data: { spaceId, title: `Summary handbook ${stamp}` } });
    const version = await prisma.documentVersion.create({
      data: {
        documentId: doc.id,
        versionNo: 1,
        storageKey: `e2e-251/${stamp}/a.pdf`,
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
        data: { email: `e2e-summary-${key.toLowerCase()}-${stamp}@school.edu`, fullName: key, status: 'ACTIVE' },
      });
      await prisma.userAssignment.create({ data: { userId: created.id, schoolId, roleId: role.id } });
      ids[key] = created.id;
    }
    conversationId = (await prisma.conversation.create({ data: { userId: ids.Student, spaceId, title: `Mine ${stamp}` } })).id;
    otherConversationId = (await prisma.conversation.create({ data: { userId: ids.OtherStudent, spaceId, title: `Theirs ${stamp}` } })).id;

    vi.spyOn(ragService, 'query').mockImplementation(async (req: RagQueryRequest): Promise<RagAnswerResponse> => {
      received.push(req);
      const now = new Date().toISOString();
      return {
        contractVersion: '1.0',
        requestId: req.requestId ?? null,
        id: req.messageId,
        conversationId: req.conversationId,
        role: 'assistant',
        content: 'A short answer.',
        modelUsed: 'mock-rag-v1',
        parameters: nextParameters,
        status: 'done',
        notEnoughEvidence: true,
        citations: [],
        createdAt: now,
        updatedAt: now,
      };
    });
  });

  afterEach(() => {
    nextParameters = null;
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await prisma.user.deleteMany({ where: { email: { contains: `-${stamp}@school.edu` } } });
    await prisma.school.deleteMany({ where: { name: { contains: 'Test E2E Summary School' } } });
    await app.close();
  });

  it('has no summary at first, and an answer without one stores nothing', async () => {
    expect(await storedSummary()).toBeNull();
    await askAndWait(ids.Student, conversationId, 'What is in the handbook?');
    expect(received.at(-1)?.rollingSummary ?? null).toBeNull();
    expect(await storedSummary()).toBeNull();
  });

  it('stores the summary returned with an answer', async () => {
    nextParameters = { rollingSummary: 'Recap A: handbook basics.', rollingSummaryUpdated: true };
    await askAndWait(ids.Student, conversationId, 'And the exam rules?');
    expect(await storedSummary()).toBe('Recap A: handbook basics.');
    const row = await prisma.conversation.findUniqueOrThrow({ where: { id: conversationId } });
    expect(row.rollingSummaryUpdatedAt).toBeInstanceOf(Date);
  });

  it('sends the stored summary with the next question, and keeps it when the answer only repeats it', async () => {
    nextParameters = { rollingSummary: 'Recap A: handbook basics.', rollingSummaryUpdated: false };
    await askAndWait(ids.Student, conversationId, 'What about holidays?');
    expect(received.at(-1)?.rollingSummary).toBe('Recap A: handbook basics.');
    expect(await storedSummary()).toBe('Recap A: handbook basics.');
  });

  it('keeps the stored summary when the answer has no parameters at all', async () => {
    nextParameters = null;
    await askAndWait(ids.Student, conversationId, 'Anything else?');
    expect(received.at(-1)?.rollingSummary).toBe('Recap A: handbook basics.');
    expect(await storedSummary()).toBe('Recap A: handbook basics.');
  });

  it('replaces it by a newer one, cut to the 4000 characters of the contract', async () => {
    nextParameters = { rollingSummary: 'z'.repeat(4500), rollingSummaryUpdated: true };
    await askAndWait(ids.Student, conversationId, 'Summarize please.');
    expect(await storedSummary()).toBe('z'.repeat(4000));
  });

  it('never returns the summary: not in the conversation, the messages, or the answers', async () => {
    nextParameters = { rollingSummary: 'Recap SECRET-251', rollingSummaryUpdated: true, temperature: 0.2 };
    const status = await askAndWait(ids.Student, conversationId, 'One more question.');
    expect(await storedSummary()).toBe('Recap SECRET-251');

    const token = await bearer(ids.Student);
    const detail = await http().get(`/conversations/${conversationId}`).set('Authorization', token).expect(200);
    const messages = await http().get(`/conversations/${conversationId}/messages`).set('Authorization', token).expect(200);
    const list = await http().get('/conversations').query({ limit: 100 }).set('Authorization', token).expect(200);
    const saved = await http().get('/conversations/saved-answers').query({ limit: 100 }).set('Authorization', token).expect(200);
    for (const body of [detail.body, messages.body, list.body, saved.body, status]) {
      expect(JSON.stringify(body)).not.toContain('SECRET-251');
      expect(JSON.stringify(body)).not.toContain('rollingSummary"');
    }
    expect(Object.keys(detail.body)).not.toContain('rollingSummary');
  });

  it("keeps each conversation's summary to its owner", async () => {
    await http().get(`/conversations/${conversationId}`).set('Authorization', await bearer(ids.OtherStudent)).expect(404);
    nextParameters = null;
    await askAndWait(ids.OtherStudent, otherConversationId, 'Hello from someone else.');
    expect(received.at(-1)?.conversationId).toBe(otherConversationId);
    expect(received.at(-1)?.rollingSummary ?? null).toBeNull();
    expect(await storedSummary(otherConversationId)).toBeNull();
  });

  it('deletes the summary when the conversation is deleted', async () => {
    nextParameters = { rollingSummary: 'To be deleted with conversation', rollingSummaryUpdated: true };
    await askAndWait(ids.Student, conversationId, 'Final question before deletion.');
    expect(await storedSummary(conversationId)).toBe('To be deleted with conversation');

    await http().delete(`/conversations/${conversationId}`).set('Authorization', await bearer(ids.Student)).expect(204);
    const row = await prisma.conversation.findUniqueOrThrow({ where: { id: conversationId } });
    expect(row.deletedAt).toBeInstanceOf(Date);
    expect(row.rollingSummary).toBeNull();
    expect(row.rollingSummaryUpdatedAt).toBeNull();
  });
});
