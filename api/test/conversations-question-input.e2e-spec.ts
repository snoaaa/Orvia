import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import { TokenService } from '../src/auth/services/token.service.js';
import { HttpExceptionFilter } from '../src/common/filters/http-exception.filter.js';
import { ChatRateLimiterService } from '../src/conversations/services/chat-rate-limiter.service.js';
import { PrismaService } from '../src/database/prisma.service.js';

/** Question input at the gateway (#266): cleaned or refused, and limited per user. */
describe('Question input and chat rate limit (e2e, #266)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  const stamp = Date.now();
  const auth: Record<string, string> = {};
  const conversations: Record<string, string> = {};
  const LIMITS = { questionsPerMinute: 10, requestsPerMinute: 15 };

  const http = () => request(app.getHttpServer());
  const ask = (as: string, body: unknown) =>
    http().post(`/conversations/${conversations[as]}/messages`).set('Authorization', auth[as]).send(body as object);

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ChatRateLimiterService)
      .useValue(new ChatRateLimiterService({ get: () => LIMITS } as never))
      .compile();
    app = moduleFixture.createNestApplication();
    app.useGlobalFilters(new HttpExceptionFilter());
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
    await app.init();
    prisma = app.get(PrismaService);
    const tokens = app.get(TokenService);

    const schoolId = (await prisma.school.create({ data: { name: `Test E2E Input School ${stamp}` } })).id;
    const spaceId = (await prisma.space.create({ data: { schoolId, name: `Input space ${stamp}` } })).id;
    const role = await prisma.role.findUniqueOrThrow({ where: { name: 'STUDENT' } });
    for (const key of ['Cleaner', 'Sender', 'Other', 'Offline', 'Reader']) {
      const user = await prisma.user.create({
        data: { email: `e2e-input-${key.toLowerCase()}-${stamp}@school.edu`, fullName: key, status: 'ACTIVE' },
      });
      await prisma.userAssignment.create({ data: { userId: user.id, schoolId, roleId: role.id } });
      conversations[key] = (await prisma.conversation.create({ data: { userId: user.id, spaceId, title: key } })).id;
      auth[key] = `Bearer ${(await tokens.issueAccessToken(user.id)).accessToken}`;
    }
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { email: { contains: `-${stamp}@school.edu` } } });
    await prisma.school.deleteMany({ where: { name: `Test E2E Input School ${stamp}` } });
    await app.close();
  });

  it('stores the question cleaned', async () => {
    await ask('Cleaner', { question: '\uFEFF What\u0007  is \t a\u200B derivative?\r\n\r\n\r\nThanks ' }).expect(201);
    const stored = await prisma.message.findFirstOrThrow({
      where: { conversationId: conversations.Cleaner, role: 'user' },
    });
    expect(stored.content).toBe('What is a derivative?\n\nThanks');
  });

  it.each([
    ['too long', 'x'.repeat(4001), 'The question is too long: 4000 characters at most'],
    ['binary', '\u0000\u0001PK', 'The question must be plain text: files and binary content are not accepted'],
    ['empty', '\u200B', 'The question is empty'],
  ])('refuses a question that is %s, with a clear message', async (_label, question, message) => {
    const res = await ask('Cleaner', { question }).expect(400);
    expect(res.body.message).toEqual([message]);
  });

  it('explains the refusal in the language of the user (#305)', async () => {
    const refused = (language: string) => ask('Cleaner', { question: '' }).set('Accept-Language', language).expect(400);
    expect((await refused('fr')).body.message).toEqual(['La question est vide']);
    expect((await refused('en-GB,fr;q=0.5')).body.message).toEqual(['The question is empty']);
  });

  it('refuses a body that is too large or is not JSON', async () => {
    await ask('Cleaner', { question: 'x'.repeat(200_000) }).expect(413);
    await http()
      .post(`/conversations/${conversations.Cleaner}/messages`)
      .set('Authorization', auth.Cleaner)
      .set('Content-Type', 'application/json')
      .send('{"question":')
      .expect(400);
  });

  it('applies the same rules to the questions queued offline', async () => {
    const queue = (as: string, content: string) =>
      http()
        .post('/mobile-sync/pending-questions')
        .set('Authorization', auth[as])
        .send({ deviceId: 'device-1', conversationId: conversations[as], content });
    expect((await queue('Cleaner', ' What  is it? ').expect(201)).body.content).toBe('What is it?');
    await queue('Cleaner', 'x'.repeat(4001)).expect(400);

    for (let i = 0; i < LIMITS.questionsPerMinute; i++) await queue('Offline', `Offline ${i}`).expect(201);
    const limited = await queue('Offline', 'One too many?').expect(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('answers 429 with a retry hint above the limit, for that user only', async () => {
    // Refused questions count too, whatever is wrong with them.
    for (let i = 0; i < LIMITS.questionsPerMinute; i++) await ask('Sender', { question: '' }).expect(400);

    const res = await ask('Sender', { question: 'One too many?' }).expect(429);
    const seconds = Number(res.headers['retry-after']);
    expect(seconds).toBeGreaterThan(0);
    expect(seconds).toBeLessThanOrEqual(60);
    expect(res.body).toMatchObject({ statusCode: 429, message: expect.stringContaining(`Try again in ${seconds} second`) });
    expect(await prisma.message.count({ where: { conversationId: conversations.Sender } })).toBe(0);

    await ask('Other', { question: 'Mine is accepted?' }).expect(201);
    // Reading the history has its own limit.
    await http().get('/conversations').set('Authorization', auth.Sender).expect(200);
  });

  it('limits the other chat requests, and never the unauthenticated ones, which stay 401', async () => {
    const read = () => http().get('/conversations').set('Authorization', auth.Reader);
    for (let i = 0; i < LIMITS.requestsPerMinute; i++) await read().expect(200);
    await read().expect(429);
    await http().get('/conversations').expect(401);
  });
});
