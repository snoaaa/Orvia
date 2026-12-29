import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types.js';
import { randomUUID } from 'node:crypto';
import { AppModule } from '../src/app.module.js';
import { TokenService } from '../src/auth/services/token.service.js';
import { setupSwagger } from '../src/config/swagger/index.js';
import { PrismaService } from '../src/database/prisma.service.js';

/**
 * Client request ids (#289): a question or a conversation sent again with the same `clientRequestId` (e.g. the
 * app was killed while sending a question asked offline) returns what the first request created, so nothing is
 * stored twice.
 */
describe('Client request ids on conversations and questions (e2e, #289)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let tokens: TokenService;
  const stamp = Date.now();
  let schoolId = '';
  let spaceId = '';
  let studentId = '';
  let otherStudentId = '';

  const http = () => request(app.getHttpServer());
  const bearer = async (id: string) => `Bearer ${(await tokens.issueAccessToken(id)).accessToken}`;
  const check = <T extends { status: number; body: unknown }>(res: T, status: number): T => {
    expect({ status: res.status, body: res.body }).toMatchObject({ status });
    return res;
  };
  const createConversation = async (as: string, body: Record<string, unknown>) =>
    http().post('/conversations').set('Authorization', await bearer(as)).send(body);
  const ask = async (as: string, conversation: string, body: Record<string, unknown>) =>
    http().post(`/conversations/${conversation}/messages`).set('Authorization', await bearer(as)).send(body);

  async function user(key: string) {
    const role = await prisma.role.findUniqueOrThrow({ where: { name: 'STUDENT' } });
    const created = await prisma.user.create({
      data: { email: `e2e-idem-${key.toLowerCase()}-${stamp}@school.edu`, fullName: key, status: 'ACTIVE' },
    });
    await prisma.userAssignment.create({ data: { userId: created.id, schoolId, roleId: role.id } });
    return created.id;
  }

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
    setupSwagger(app, { enabled: true, protected: false, path: 'api/docs' });
    await app.init();
    prisma = app.get(PrismaService);
    tokens = app.get(TokenService);

    schoolId = (await prisma.school.create({ data: { name: `Test E2E Idempotency School ${stamp}` } })).id;
    spaceId = (await prisma.space.create({ data: { schoolId, name: `Idempotency space ${stamp}` } })).id;
    // A student sees a space only when it holds an available document published to them.
    const doc = await prisma.document.create({ data: { spaceId, title: `Idem doc ${stamp}` } });
    const version = await prisma.documentVersion.create({
      data: { documentId: doc.id, storageKey: `e2e-289/${stamp}/${doc.id}.txt`, mimeType: 'text/plain', checksum: `sha-${doc.id}`, status: 'available' },
    });
    await prisma.document.update({ where: { id: doc.id }, data: { currentVersionId: version.id } });
    await prisma.documentAccess.create({ data: { documentId: doc.id, targetType: 'school', targetId: schoolId, schoolId } });

    studentId = await user('Student');
    otherStudentId = await user('OtherStudent');
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { email: { contains: `-${stamp}@school.edu` } } });
    await prisma.school.deleteMany({ where: { name: { contains: 'Test E2E Idempotency School' } } });
    await app.close();
  });

  describe('POST /conversations/:id/messages', () => {
    let conversationId = '';
    beforeAll(async () => {
      conversationId = (await prisma.conversation.create({ data: { userId: studentId, spaceId, title: `Idem ${stamp}` } })).id;
    });

    it('stores one question for the same key sent twice: 201 then 200 with the same answer', async () => {
      const key = randomUUID();
      const first = check(await ask(studentId, conversationId, { question: 'Is this stored once?', clientRequestId: key }), 201);
      const second = check(await ask(studentId, conversationId, { question: 'Is this stored once?', clientRequestId: key }), 200);

      expect(second.body.id).toBe(first.body.id);
      expect(second.body).toMatchObject({ conversationId, role: 'assistant', status: 'pending' });

      const stored = await prisma.message.findMany({ where: { conversationId, clientRequestId: key } });
      expect(stored).toHaveLength(1);
      const userMessages = await prisma.message.count({ where: { conversationId, role: 'user', content: 'Is this stored once?' } });
      expect(userMessages).toBe(1);
    });

    it('keeps the first question when a repeat carries other text', async () => {
      const key = randomUUID();
      const first = check(await ask(studentId, conversationId, { question: 'Original text', clientRequestId: key }), 201);
      const second = check(await ask(studentId, conversationId, { question: 'Changed text', clientRequestId: key }), 200);
      expect(second.body.id).toBe(first.body.id);
      expect(await prisma.message.count({ where: { conversationId, content: 'Changed text' } })).toBe(0);
    });

    it('stores one question when the same key is sent at the same time', async () => {
      const key = randomUUID();
      const results = await Promise.all(
        [1, 2, 3].map(() => ask(studentId, conversationId, { question: 'Concurrent question', clientRequestId: key })),
      );
      expect(results.map((r) => r.status).sort((a, b) => a - b)).toEqual([200, 200, 201]);
      expect(new Set(results.map((r) => r.body.id)).size).toBe(1);
      expect(await prisma.message.count({ where: { conversationId, clientRequestId: key } })).toBe(1);
      expect(await prisma.message.count({ where: { conversationId, role: 'user', content: 'Concurrent question' } })).toBe(1);
    });

    it('treats different keys, and no key, as different questions', async () => {
      const a = check(await ask(studentId, conversationId, { question: 'Different keys', clientRequestId: randomUUID() }), 201);
      const b = check(await ask(studentId, conversationId, { question: 'Different keys', clientRequestId: randomUUID() }), 201);
      const c = check(await ask(studentId, conversationId, { question: 'Different keys' }), 201);
      const d = check(await ask(studentId, conversationId, { question: 'Different keys' }), 201);
      expect(new Set([a.body.id, b.body.id, c.body.id, d.body.id]).size).toBe(4);
    });

    it('refuses a key that is not a UUID with 400', async () => {
      check(await ask(studentId, conversationId, { question: 'Q', clientRequestId: 'not-a-uuid' }), 400);
    });

    it("does not let another user replay a key in someone else's conversation", async () => {
      const key = randomUUID();
      check(await ask(studentId, conversationId, { question: 'Mine', clientRequestId: key }), 201);
      check(await ask(otherStudentId, conversationId, { question: 'Not mine', clientRequestId: key }), 404);
    });
  });

  describe('POST /conversations', () => {
    it('creates one conversation for the same key sent twice: 201 then 200', async () => {
      const key = randomUUID();
      const body = { userId: studentId, spaceId, title: `Created once ${stamp}`, clientRequestId: key };
      const first = check(await createConversation(studentId, body), 201);
      const second = check(await createConversation(studentId, body), 200);

      expect(second.body.id).toBe(first.body.id);
      expect(await prisma.conversation.count({ where: { userId: studentId, clientRequestId: key } })).toBe(1);
    });

    it('creates one conversation when the same key is sent at the same time', async () => {
      const key = randomUUID();
      const body = { userId: studentId, spaceId, title: `Concurrent ${stamp}`, clientRequestId: key };
      const results = await Promise.all([1, 2, 3].map(() => createConversation(studentId, body)));
      expect(results.map((r) => r.status).sort((a, b) => a - b)).toEqual([200, 200, 201]);
      expect(new Set(results.map((r) => r.body.id)).size).toBe(1);
    });

    it('lets two users use the same key independently', async () => {
      const key = randomUUID();
      const a = check(await createConversation(studentId, { userId: studentId, spaceId, title: `A ${stamp}`, clientRequestId: key }), 201);
      const b = check(await createConversation(otherStudentId, { userId: otherStudentId, spaceId, title: `B ${stamp}`, clientRequestId: key }), 201);
      expect(a.body.id).not.toBe(b.body.id);
    });

    it('still works without a key, and refuses a key that is not a UUID', async () => {
      check(await createConversation(studentId, { userId: studentId, spaceId, title: `No key ${stamp}` }), 201);
      check(await createConversation(studentId, { userId: studentId, spaceId, title: 'Bad', clientRequestId: '123' }), 400);
    });
  });

  it('publishes clientRequestId and the 200 replay in the OpenAPI document', async () => {
    const doc = (await http().get('/api/docs-json').expect(200)).body;
    for (const schema of ['AskQuestionDto', 'CreateConversationDto']) {
      expect(doc.components.schemas[schema].properties.clientRequestId).toMatchObject({ type: 'string', format: 'uuid' });
      expect(doc.components.schemas[schema].required ?? []).not.toContain('clientRequestId');
    }
    expect(Object.keys(doc.paths['/conversations/{id}/messages'].post.responses)).toEqual(expect.arrayContaining(['200', '201']));
    expect(Object.keys(doc.paths['/conversations'].post.responses)).toEqual(expect.arrayContaining(['200', '201']));
  });
});
