import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { AuthUserService } from '../src/auth/services/auth-user.service.js';
import { TokenService } from '../src/auth/services/token.service.js';
import { ConversationsService } from '../src/conversations/services/conversations.service.js';
import { PrismaService } from '../src/database/prisma.service.js';
import { RAG_SERVICE, RagContractError, type RagService } from '../src/rag-client/index.js';

/**
 * E2E DB verification for #264:
 * - Every RAG query persists real timings, tokens, citations, and configured USD cost in `rag_request_metrics`.
 * - Failed / timed-out RAG calls persist an error metric row with `status` and `errorCode`.
 * - `GET /rag-performance/metrics` & `GET /rag-performance/summary` read and aggregate real DB telemetry scoped to admin role.
 */
describe('RAG Real Metrics & Dashboard Aggregates (e2e) (#264)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let authUsers: AuthUserService;
  let tokens: TokenService;
  let conversations: ConversationsService;
  let ragService: RagService;

  const stamp = Date.now();
  const tag = `METRICS264-${stamp}`;

  let schoolAId = '';
  let schoolBId = '';
  let spaceAId = '';
  let spaceBId = '';
  let docAId = '';
  let verAId = '';
  let studentAId = '';
  let adminAId = '';
  let platformAdminId = '';
  let convAId = '';
  let convBId = '';

  const http = () => request(app.getHttpServer());
  const bearer = async (id: string) => `Bearer ${(await tokens.issueAccessToken(id)).accessToken}`;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }),
    );
    await app.init();

    prisma = app.get(PrismaService);
    authUsers = app.get(AuthUserService);
    tokens = app.get(TokenService);
    conversations = app.get(ConversationsService);
    ragService = app.get<RagService>(RAG_SERVICE);

    const roleStudent = await prisma.role.findUniqueOrThrow({ where: { name: 'STUDENT' } });
    const roleSchoolAdmin = await prisma.role.findUniqueOrThrow({ where: { name: 'SCHOOL_ADMIN' } });

    schoolAId = (await prisma.school.create({ data: { name: `${tag} School A` } })).id;
    schoolBId = (await prisma.school.create({ data: { name: `${tag} School B` } })).id;
    spaceAId = (await prisma.space.create({ data: { schoolId: schoolAId, name: `${tag} Space A`, language: 'fr' } })).id;
    spaceBId = (await prisma.space.create({ data: { schoolId: schoolBId, name: `${tag} Space B`, language: 'en' } })).id;

    const docA = await prisma.document.create({ data: { spaceId: spaceAId, title: `${tag} Guide` } });
    docAId = docA.id;
    const verA = await prisma.documentVersion.create({
      data: {
        documentId: docAId,
        versionNo: 1,
        storageKey: `e2e-264/${stamp}/guide.pdf`,
        mimeType: 'application/pdf',
        checksum: 'd'.repeat(64),
        status: 'available',
      },
    });
    verAId = verA.id;
    await prisma.document.update({ where: { id: docAId }, data: { currentVersionId: verAId } });
    await prisma.documentAccess.create({
      data: { documentId: docAId, schoolId: schoolAId, targetType: 'school', targetId: schoolAId },
    });

    const docB = await prisma.document.create({ data: { spaceId: spaceBId, title: `${tag} Doc B` } });
    const verB = await prisma.documentVersion.create({
      data: {
        documentId: docB.id,
        versionNo: 1,
        storageKey: `e2e-264/${stamp}/b.pdf`,
        mimeType: 'application/pdf',
        checksum: 'e'.repeat(64),
        status: 'available',
      },
    });
    await prisma.document.update({ where: { id: docB.id }, data: { currentVersionId: verB.id } });
    await prisma.documentAccess.create({
      data: { documentId: docB.id, schoolId: schoolBId, targetType: 'school', targetId: schoolBId },
    });

    studentAId = (
      await prisma.user.create({
        data: { email: `e2e-264-student-${stamp}@school.edu`, fullName: 'Student 264', status: 'ACTIVE' },
      })
    ).id;
    await prisma.userAssignment.create({
      data: { userId: studentAId, schoolId: schoolAId, roleId: roleStudent.id },
    });

    adminAId = (
      await prisma.user.create({
        data: { email: `e2e-264-admin-${stamp}@school.edu`, fullName: 'Admin 264', status: 'ACTIVE' },
      })
    ).id;
    await prisma.userAssignment.create({
      data: { userId: adminAId, schoolId: schoolAId, roleId: roleSchoolAdmin.id },
    });

    const studentBId = (
      await prisma.user.create({
        data: { email: `e2e-264-studentb-${stamp}@school.edu`, fullName: 'Student B 264', status: 'ACTIVE' },
      })
    ).id;
    await prisma.userAssignment.create({
      data: { userId: studentBId, schoolId: schoolBId, roleId: roleStudent.id },
    });

    platformAdminId = (
      await prisma.user.findFirstOrThrow({
        where: { assignments: { some: { role: { name: 'PLATFORM_ADMIN' }, deletedAt: null } } },
      })
    ).id;

    convAId = (
      await prisma.conversation.create({
        data: { userId: studentAId, spaceId: spaceAId, title: `${tag} Conv A` },
      })
    ).id;
    convBId = (
      await prisma.conversation.create({
        data: { userId: studentBId, spaceId: spaceBId, title: `${tag} Conv B` },
      })
    ).id;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { email: { contains: `-${stamp}@school.edu` } } });
    await prisma.school.deleteMany({ where: { name: { startsWith: tag } } });
    await app.close();
  });

  it('persists real RAG timings, tokens, computed cost, insufficient evidence, and failures in rag_request_metrics', async () => {
    const actorA = await authUsers.load(studentAId);
    expect(actorA).not.toBeNull();

    // 1. Grounded answer with real DeepSeek metrics & real citation versionId
    vi.spyOn(ragService, 'query').mockImplementationOnce(async (req) => ({
      contractVersion: '1.0',
      requestId: req.requestId ?? 'req-264-grounded',
      id: req.messageId,
      conversationId: req.conversationId,
      role: 'assistant',
      content: 'Le règlement précise les horaires [1].',
      modelUsed: 'deepseek-chat',
      status: 'done',
      notEnoughEvidence: false,
      citations: [
        {
          id: '11111111-1111-4111-8111-111111111111',
          marker: 1,
          documentId: docAId,
          versionId: verAId,
          documentName: `${tag} Guide`,
          versionNumber: 1,
          pageOrImageId: 'page-1',
          excerpt: 'Ouvert de 8h à 19h.',
          zone: { x: 0.1, y: 0.2, width: 0.6, height: 0.1 },
          available: true,
        },
      ],
      retrievedPassages: [{ chunkId: 'chunk-1', score: 0.91 }],
      metrics: {
        modelUsed: 'deepseek-chat',
        latencyTotalMs: 820,
        retrievalMs: 110,
        rerankMs: 45,
        generationMs: 665,
        tokensIn: 1000,
        tokensOut: 500,
        cost: 0,
        chunksRetrieved: 6,
        chunksUsed: 2,
        citationsValid: 1,
        citationsInvalid: 0,
        insufficientEvidence: false,
        status: 'success',
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }));

    const grounded = await conversations.queryRagWithUserContext(
      convAId,
      { question: 'Quels sont les horaires ?', spaceIds: [spaceAId] },
      actorA!,
    );
    expect(grounded.answer.notEnoughEvidence).toBe(false);

    const groundedMetric = await prisma.ragRequestMetric.findUniqueOrThrow({
      where: { messageId: grounded.answer.id },
    });
    expect(groundedMetric.modelUsed).toBe('deepseek-chat');
    expect(groundedMetric.latencyTotalMs).toBe(820);
    expect(groundedMetric.retrievalMs).toBe(110);
    expect(groundedMetric.rerankMs).toBe(45);
    expect(groundedMetric.generationMs).toBe(665);
    expect(groundedMetric.tokensIn).toBe(1000);
    expect(groundedMetric.tokensOut).toBe(500);
    // Computed from configured DeepSeek prices: (1000 * 0.14 + 500 * 0.28) / 1e6 = 0.00028
    expect(groundedMetric.cost).toBeCloseTo(0.00028, 8);
    expect(groundedMetric.citationsValid).toBe(1);
    expect(groundedMetric.insufficientEvidence).toBe(false);
    expect(groundedMetric.status).toBe('success');

    // 2. Insufficient evidence answer
    vi.spyOn(ragService, 'query').mockImplementationOnce(async (req) => ({
      contractVersion: '1.0',
      requestId: req.requestId ?? 'req-264-nee',
      id: req.messageId,
      conversationId: req.conversationId,
      role: 'assistant',
      content: 'Pas assez d’éléments vérifiés.',
      modelUsed: 'policy-no-evidence',
      status: 'done',
      notEnoughEvidence: true,
      citations: [],
      metrics: {
        modelUsed: 'policy-no-evidence',
        latencyTotalMs: 140,
        retrievalMs: 100,
        rerankMs: 40,
        generationMs: 0,
        tokensIn: 0,
        tokensOut: 0,
        cost: 0,
        chunksRetrieved: 4,
        chunksUsed: 0,
        citationsValid: 0,
        citationsInvalid: 0,
        insufficientEvidence: true,
        status: 'success',
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }));
    await conversations.queryRagWithUserContext(
      convAId,
      { question: 'Question hors corpus ?', spaceIds: [spaceAId] },
      actorA!,
    );

    // 3. Failure via askQuestion background flow -> message status 'failed' & error metric recorded
    vi.spyOn(ragService, 'query').mockRejectedValueOnce(
      new RagContractError({
        errorCode: 'RAG_TIMEOUT',
        message: 'RAG timed out',
        requestId: 'req-264-timeout',
      }),
    );
    const pendingMsg = await conversations.askQuestion(convAId, { question: 'Test timeout', spaceIds: [spaceAId] }, actorA!);

    // Poll status until failed
    let statusBody: Record<string, unknown> = {};
    for (let attempt = 0; attempt < 30; attempt++) {
      const res = await http()
        .get(`/conversations/${convAId}/messages/${pendingMsg.id}/status`)
        .set('Authorization', await bearer(studentAId))
        .expect(200);
      statusBody = res.body;
      if (statusBody.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(statusBody.status).toBe('failed');
    expect(statusBody.errorCode).toBe('RAG_TIMEOUT');

    // Also add one School B metric so school scoping is tested end-to-end
    const convB = await prisma.conversation.findUniqueOrThrow({ where: { id: convBId } });
    const msgB = await prisma.message.create({
      data: {
        conversationId: convB.id,
        role: 'assistant',
        content: 'School B answer',
        modelUsed: 'deepseek-chat',
        status: 'done',
      },
    });
    await prisma.ragRequestMetric.create({
      data: {
        messageId: msgB.id,
        modelUsed: 'deepseek-chat',
        latencyTotalMs: 500,
        tokensIn: 500,
        tokensOut: 100,
        cost: 0.000098,
        status: 'success',
      },
    });

    // School A admin sees ONLY School A's 3 metrics and School A's summary aggregates
    const listA = await http()
      .get('/rag-performance/metrics')
      .set('Authorization', await bearer(adminAId))
      .expect(200);
    expect(listA.body).toHaveLength(3);
    expect(listA.body.some((m: { messageId: string }) => m.messageId === msgB.id)).toBe(false);

    // School A admin cannot query School B
    await http()
      .get(`/rag-performance/metrics?schoolId=${schoolBId}`)
      .set('Authorization', await bearer(adminAId))
      .expect(403);

    const summaryA = await http()
      .get('/rag-performance/summary?range=7d')
      .set('Authorization', await bearer(adminAId))
      .expect(200);
    expect(summaryA.body.scope).toBe('school');
    expect(summaryA.body.totals.requests).toBe(3);
    expect(summaryA.body.totals.errors).toBe(1);
    expect(summaryA.body.totals.notEnoughEvidence).toBe(1);
    expect(summaryA.body.totals.totalCost).toBeCloseTo(0.00028, 6);
    expect(summaryA.body.totals.totalTokensIn).toBe(1000);
    expect(summaryA.body.totals.totalTokensOut).toBe(500);

    // Platform admin querying School B sees School B's metric
    const summaryB = await http()
      .get(`/rag-performance/summary?range=7d&schoolId=${schoolBId}`)
      .set('Authorization', await bearer(platformAdminId))
      .expect(200);
    expect(summaryB.body.scope).toBe('platform');
    expect(summaryB.body.totals.requests).toBe(1);
    expect(summaryB.body.totals.totalCost).toBeCloseTo(0.000098, 6);
  });
});
