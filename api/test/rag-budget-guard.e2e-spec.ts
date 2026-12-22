import { INestApplication, Logger, ValidationPipe } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import * as nodeHttp from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { TokenService } from '../src/auth/services/token.service.js';
import { PrismaService } from '../src/database/prisma.service.js';
import { RAG_SERVICE, type RagService } from '../src/rag-client/index.js';
import { RagBudgetGuardService } from '../src/rag-performance/services/rag-budget-guard.service.js';

/**
 * E2E DB verification for #265:
 * - Per-user and per-school daily question quotas return a clear friendly message (not an HTTP/status error).
 * - Global daily spend guard warns at 70%, returns a friendly notice at 100%, and invokes configured HTTP fallback.
 * - `GET /rag-performance/consumption` exposes global/school/user consumption to platform & school admins strictly scoped.
 */
describe('RAG Quota & Daily Budget Guard (e2e) (#265)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let tokens: TokenService;
  let ragService: RagService;
  let budgetGuard: RagBudgetGuardService;
  let fallbackServer: nodeHttp.Server;
  let fallbackBaseUrl = '';
  let fallbackCalls = 0;

  const stamp = Date.now();
  const tag = `BUDGET265-${stamp}`;

  let schoolAId = '';
  let schoolBId = '';
  let spaceAId = '';
  let spaceBId = '';
  let studentA1Id = '';
  let studentA2Id = '';
  let studentB1Id = '';
  let adminAId = '';
  let platformAdminId = '';
  let convA1Id = '';
  let convA2Id = '';
  let convB1Id = '';

  const http = () => request(app.getHttpServer());
  const bearer = async (id: string) => `Bearer ${(await tokens.issueAccessToken(id)).accessToken}`;

  async function askAndWaitDone(token: string, conversationId: string, spaceId: string, question: string) {
    const askRes = await http()
      .post(`/conversations/${conversationId}/messages`)
      .set('Authorization', token)
      .send({ question, spaceIds: [spaceId] })
      .expect(201);

    const messageId = askRes.body.id as string;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const statusRes = await http()
        .get(`/conversations/${conversationId}/messages/${messageId}/status`)
        .set('Authorization', token)
        .expect(200);
      if (statusRes.body.status === 'done' && statusRes.body.answer) {
        expect(statusRes.body.ready).toBe(true);
        expect(statusRes.body.errorCode).toBeNull();
        return statusRes.body.answer as {
          id: string;
          status: string;
          content: string;
          modelUsed: string;
          notEnoughEvidence: boolean;
        };
      }
      if (statusRes.body.status === 'failed') {
        throw new Error(`Unexpected failed status for message ${messageId}: ${statusRes.body.errorCode}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    throw new Error(`Timed out waiting for message ${messageId} in conversation ${conversationId}`);
  }

  beforeAll(async () => {
    fallbackServer = nodeHttp.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/internal/v1/query') {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          fallbackCalls += 1;
          const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            requestId?: string;
            conversationId: string;
            messageId: string;
          };
          const nowIso = new Date().toISOString();
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              contractVersion: '1.0',
              requestId: payload.requestId ?? 'fallback-req',
              id: payload.messageId,
              conversationId: payload.conversationId,
              role: 'assistant',
              content: 'Fallback response from secondary RAG service.',
              modelUsed: 'local-fallback-llama',
              status: 'done',
              notEnoughEvidence: false,
              citations: [],
              retrievedPassages: [],
              metrics: {
                modelUsed: 'local-fallback-llama',
                latencyTotalMs: 95,
                retrievalMs: 25,
                rerankMs: 10,
                generationMs: 60,
                tokensIn: 120,
                tokensOut: 30,
                cost: 0,
                chunksRetrieved: 2,
                chunksUsed: 1,
                citationsValid: 0,
                citationsInvalid: 0,
                insufficientEvidence: false,
                status: 'success',
              },
              createdAt: nowIso,
              updatedAt: nowIso,
            }),
          );
        });
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => {
      fallbackServer.listen(0, '127.0.0.1', () => {
        const addr = fallbackServer.address() as AddressInfo;
        fallbackBaseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }),
    );
    await app.init();

    prisma = app.get(PrismaService);
    tokens = app.get(TokenService);
    ragService = app.get<RagService>(RAG_SERVICE);
    budgetGuard = app.get(RagBudgetGuardService);

    const roleStudent = await prisma.role.findUniqueOrThrow({ where: { name: 'STUDENT' } });
    const roleSchoolAdmin = await prisma.role.findUniqueOrThrow({ where: { name: 'SCHOOL_ADMIN' } });

    schoolAId = (await prisma.school.create({ data: { name: `${tag} School A` } })).id;
    schoolBId = (await prisma.school.create({ data: { name: `${tag} School B` } })).id;
    spaceAId = (await prisma.space.create({ data: { schoolId: schoolAId, name: `${tag} Space A`, language: 'en' } })).id;
    spaceBId = (await prisma.space.create({ data: { schoolId: schoolBId, name: `${tag} Space B`, language: 'fr' } })).id;

    const docA = await prisma.document.create({ data: { spaceId: spaceAId, title: `${tag} Handbook A` } });
    const verA = await prisma.documentVersion.create({
      data: {
        documentId: docA.id,
        versionNo: 1,
        storageKey: `e2e-265/${stamp}/a.pdf`,
        mimeType: 'application/pdf',
        checksum: 'a'.repeat(64),
        status: 'available',
      },
    });
    await prisma.document.update({ where: { id: docA.id }, data: { currentVersionId: verA.id } });
    await prisma.documentAccess.create({
      data: { documentId: docA.id, schoolId: schoolAId, targetType: 'school', targetId: schoolAId },
    });

    const docB = await prisma.document.create({ data: { spaceId: spaceBId, title: `${tag} Guide B` } });
    const verB = await prisma.documentVersion.create({
      data: {
        documentId: docB.id,
        versionNo: 1,
        storageKey: `e2e-265/${stamp}/b.pdf`,
        mimeType: 'application/pdf',
        checksum: 'b'.repeat(64),
        status: 'available',
      },
    });
    await prisma.document.update({ where: { id: docB.id }, data: { currentVersionId: verB.id } });
    await prisma.documentAccess.create({
      data: { documentId: docB.id, schoolId: schoolBId, targetType: 'school', targetId: schoolBId },
    });

    studentA1Id = (
      await prisma.user.create({
        data: { email: `e2e-265-s1-${stamp}@school.edu`, fullName: 'Student A1 265', status: 'ACTIVE' },
      })
    ).id;
    studentA2Id = (
      await prisma.user.create({
        data: { email: `e2e-265-s2-${stamp}@school.edu`, fullName: 'Student A2 265', status: 'ACTIVE' },
      })
    ).id;
    studentB1Id = (
      await prisma.user.create({
        data: { email: `e2e-265-sb-${stamp}@school.edu`, fullName: 'Student B1 265', status: 'ACTIVE' },
      })
    ).id;
    adminAId = (
      await prisma.user.create({
        data: { email: `e2e-265-adma-${stamp}@school.edu`, fullName: 'Admin A 265', status: 'ACTIVE' },
      })
    ).id;

    await prisma.userAssignment.createMany({
      data: [
        { userId: studentA1Id, schoolId: schoolAId, roleId: roleStudent.id },
        { userId: studentA2Id, schoolId: schoolAId, roleId: roleStudent.id },
        { userId: studentB1Id, schoolId: schoolBId, roleId: roleStudent.id },
        { userId: adminAId, schoolId: schoolAId, roleId: roleSchoolAdmin.id },
      ],
    });

    platformAdminId = (
      await prisma.user.findFirstOrThrow({
        where: { assignments: { some: { role: { name: 'PLATFORM_ADMIN' }, deletedAt: null } } },
      })
    ).id;

    convA1Id = (
      await prisma.conversation.create({ data: { userId: studentA1Id, spaceId: spaceAId, title: `${tag} C1` } })
    ).id;
    convA2Id = (
      await prisma.conversation.create({ data: { userId: studentA2Id, spaceId: spaceAId, title: `${tag} C2` } })
    ).id;
    convB1Id = (
      await prisma.conversation.create({ data: { userId: studentB1Id, spaceId: spaceBId, title: `${tag} CB` } })
    ).id;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await prisma.ragRequestMetric.deleteMany({
      where: { message: { conversationId: { in: [convA1Id, convA2Id, convB1Id] } } },
    });
    await prisma.message.deleteMany({
      where: { conversationId: { in: [convA1Id, convA2Id, convB1Id] } },
    });
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { email: { contains: `-${stamp}@school.edu` } } });
    await prisma.school.deleteMany({ where: { name: { startsWith: tag } } });
    await app.close();
    await new Promise<void>((resolve) => fallbackServer.close(() => resolve()));
  });

  it('enforces per-user and per-school daily quotas with friendly done messages (never raw errors)', async () => {
    vi.spyOn(budgetGuard, 'getLimitsConfig').mockReturnValue({
      dailyUserQuestionLimit: 2,
      dailySchoolQuestionLimit: 3,
      dailyBudgetUsd: 100,
      dailyBudgetWarnRatio: 0.7,
    });
    const ragSpy = vi.spyOn(ragService, 'query');

    const tokenA1 = await bearer(studentA1Id);
    const tokenA2 = await bearer(studentA2Id);
    const tokenB1 = await bearer(studentB1Id);

    // Student A1 asks Q1 and Q2 -> allowed
    const a1q1 = await askAndWaitDone(tokenA1, convA1Id, spaceAId, 'First question?');
    expect(a1q1.status).toBe('done');
    expect(a1q1.modelUsed).not.toBe('policy-budget-limit');

    const a1q2 = await askAndWaitDone(tokenA1, convA1Id, spaceAId, 'Second question?');
    expect(a1q2.status).toBe('done');
    expect(a1q2.modelUsed).not.toBe('policy-budget-limit');
    expect(ragSpy).toHaveBeenCalledTimes(2);

    // Student A1 asks Q3 -> hits per-user limit (2) -> clear friendly message, 0 new ragService calls
    const a1q3 = await askAndWaitDone(tokenA1, convA1Id, spaceAId, 'Third question?');
    expect(a1q3.status).toBe('done');
    expect(a1q3.notEnoughEvidence).toBe(true);
    expect(a1q3.modelUsed).toBe('policy-budget-limit');
    expect(a1q3.content).toContain('daily question limit (2)');
    expect(ragSpy).toHaveBeenCalledTimes(2);

    const blockedMetric = await prisma.ragRequestMetric.findUniqueOrThrow({ where: { messageId: a1q3.id } });
    expect(blockedMetric.errorCode).toBe('RAG_BUDGET_EXCEEDED');
    expect(blockedMetric.cost).toBe(0);

    // School A now has 3 user messages from today -> Student A2 hits per-school limit (3)
    const a2q1 = await askAndWaitDone(tokenA2, convA2Id, spaceAId, 'School quota test?');
    expect(a2q1.status).toBe('done');
    expect(a2q1.notEnoughEvidence).toBe(true);
    expect(a2q1.modelUsed).toBe('policy-budget-limit');
    expect(a2q1.content).toContain('Your school has reached its daily question limit (3)');
    expect(ragSpy).toHaveBeenCalledTimes(2);

    // School B Student B1 is completely unaffected by School A's limit
    const b1q1 = await askAndWaitDone(tokenB1, convB1Id, spaceBId, 'School B works?');
    expect(b1q1.status).toBe('done');
    expect(b1q1.modelUsed).not.toBe('policy-budget-limit');
    expect(ragSpy).toHaveBeenCalledTimes(3);
  });

  it('warns at 70% global spend, serves friendly message at 100%, and invokes HTTP fallback when configured', async () => {
    vi.spyOn(budgetGuard, 'getLimitsConfig').mockReturnValue({
      dailyUserQuestionLimit: 50,
      dailySchoolQuestionLimit: 200,
      dailyBudgetUsd: 1.0,
      dailyBudgetWarnRatio: 0.7,
    });
    const tokenA1 = await bearer(studentA1Id);
    const tokenPlatform = await bearer(platformAdminId);
    const tokenAdminA = await bearer(adminAId);

    // Seed an assistant message + $0.75 metric today (75% utilization -> warning, still allowed)
    const seedMsgId = randomUUID();
    await prisma.message.create({
      data: {
        id: seedMsgId,
        conversationId: convA1Id,
        role: 'assistant',
        content: 'Seeded response',
        modelUsed: 'deepseek-chat',
        status: 'done',
      },
    });
    await prisma.ragRequestMetric.create({
      data: {
        id: randomUUID(),
        messageId: seedMsgId,
        modelUsed: 'deepseek-chat',
        latencyTotalMs: 400,
        cost: 0.75,
        status: 'success',
      },
    });

    const warnSpy = vi.spyOn(Logger.prototype, 'warn');
    const warnPhase = await askAndWaitDone(tokenA1, convA1Id, spaceAId, 'Does 75% still answer?');
    expect(warnPhase.status).toBe('done');
    expect(warnPhase.modelUsed).not.toBe('policy-budget-limit');
    expect(warnSpy.mock.calls.some((call) => JSON.stringify(call[0]).includes('rag_budget_guard'))).toBe(true);

    // Check GET /rag-performance/consumption scoping before crossing 100%
    await http().get('/rag-performance/consumption').set('Authorization', tokenA1).expect(403);

    const platformView = await http()
      .get('/rag-performance/consumption')
      .set('Authorization', tokenPlatform)
      .expect(200);
    expect(platformView.body.scope).toBe('platform');
    expect(platformView.body.global).toBeTruthy();
    expect(platformView.body.global.spendUsd).toBeGreaterThanOrEqual(0.75);
    expect(platformView.body.global.warningReached).toBe(true);
    expect(platformView.body.global.budgetExceeded).toBe(false);
    expect(Array.isArray(platformView.body.schools)).toBe(true);
    expect(Array.isArray(platformView.body.topUsers)).toBe(true);

    const schoolAdminView = await http()
      .get('/rag-performance/consumption')
      .set('Authorization', tokenAdminA)
      .expect(200);
    expect(schoolAdminView.body.scope).toBe('school');
    expect(schoolAdminView.body.global).toBeNull();
    expect(schoolAdminView.body.schools.every((s: { schoolId: string }) => s.schoolId === schoolAId)).toBe(true);
    await http()
      .get(`/rag-performance/consumption?schoolId=${schoolBId}`)
      .set('Authorization', tokenAdminA)
      .expect(403);

    // Push spend past 100% ($1.05 total today) WITHOUT fallback -> friendly message
    await prisma.ragRequestMetric.update({
      where: { messageId: seedMsgId },
      data: { cost: 1.05 },
    });
    const ragSpy = vi.spyOn(ragService, 'query');
    const cappedNoFallback = await askAndWaitDone(tokenA1, convA1Id, spaceAId, 'After 100% without fallback?');
    expect(cappedNoFallback.status).toBe('done');
    expect(cappedNoFallback.notEnoughEvidence).toBe(true);
    expect(cappedNoFallback.modelUsed).toBe('policy-budget-limit');
    expect(cappedNoFallback.content).toContain("daily credit has been reached");
    expect(ragSpy).not.toHaveBeenCalled();

    // Configure fallback HTTP server at 100% spend -> invokes fallback provider and persists fallback metric
    vi.spyOn(budgetGuard, 'getBudgetFallbackConfig').mockReturnValue({
      enabled: true,
      url: fallbackBaseUrl,
      serviceToken: 'e2e-fallback-token',
      timeoutMs: 3000,
    });
    fallbackCalls = 0;

    const fallbackAnswer = await askAndWaitDone(tokenA1, convA1Id, spaceAId, 'Use fallback provider?');
    expect(fallbackCalls).toBe(1);
    expect(ragSpy).not.toHaveBeenCalled();
    expect(fallbackAnswer.status).toBe('done');
    expect(fallbackAnswer.modelUsed).toBe('local-fallback-llama');
    expect(fallbackAnswer.content).toBe('Fallback response from secondary RAG service.');

    const fallbackMetric = await prisma.ragRequestMetric.findUniqueOrThrow({ where: { messageId: fallbackAnswer.id } });
    expect(fallbackMetric.status).toBe('fallback');
    expect(fallbackMetric.modelUsed).toBe('local-fallback-llama');
  });
});
