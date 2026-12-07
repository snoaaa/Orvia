import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import type { DocumentVersionStatus } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import { TokenService } from '../src/auth/services/token.service.js';
import { PrismaService } from '../src/database/prisma.service.js';
import { STORAGE_SERVICE } from '../src/storage/storage.constants.js';
import type { StorageService } from '../src/storage/storage.service.js';

/**
 * End-to-end verification for #235:
 * - Internal webhook `POST /internal/v1/documents/versions/:versionId/status` protected strictly by
 *   `RAG_BACKEND_CALLBACK_TOKEN` (rejecting user JWTs and outbound `RAG_SERVICE_TOKEN`)
 * - Valid transition graph + durationMs, ocrConfidence, pageCount, chunkCount persistence
 * - Portal/mobile visibility of statuses and failure reasons
 * - Failed version retry (`POST /documents/versions/:versionId/retry` and `POST /documents/:id/retry`)
 */
describe('Internal RAG status callbacks and retry (e2e) (#235)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let tokens: TokenService;
  let storage: StorageService;

  const stamp = Date.now();
  const tag = `CB235_${stamp}`;
  const callbackToken = `test-rag-cb-token-${stamp}`;
  const callbackTokenPrevious = `test-rag-cb-prev-${stamp}`;
  const outboundToken = `test-rag-outbound-${stamp}`;

  const envBackup = {
    RAG_SERVICE_TOKEN: process.env.RAG_SERVICE_TOKEN,
    RAG_BACKEND_CALLBACK_TOKEN: process.env.RAG_BACKEND_CALLBACK_TOKEN,
    RAG_BACKEND_CALLBACK_TOKEN_PREVIOUS: process.env.RAG_BACKEND_CALLBACK_TOKEN_PREVIOUS,
    RAG_OUTBOX_ENABLED: process.env.RAG_OUTBOX_ENABLED,
  };

  const schools = { A: '', B: '' };
  let spaceA = '';
  const userIds: Record<string, string> = {};
  const roleIds: Record<string, string> = {};
  const createdOutboxDocIds: string[] = [];
  const storageKeys: string[] = [];

  const http = () => request(app.getHttpServer());
  const userBearer = async (userId: string) => `Bearer ${(await tokens.issueAccessToken(userId)).accessToken}`;

  const postCallback = (
    versionId: string,
    body: Record<string, unknown>,
    token: string | null = callbackToken,
    headers: Record<string, string> = {},
  ) => {
    const req = http().post(`/internal/v1/documents/versions/${versionId}/status`).send(body);
    if (token !== null) {
      req.set('Authorization', `Bearer ${token}`);
    }
    for (const [k, v] of Object.entries(headers)) {
      req.set(k, v);
    }
    return req;
  };

  async function seedDocument(title: string, initialStatus: DocumentVersionStatus = 'pending') {
    const storageKey = `e2e-235/${stamp}/${randomUUID()}.pdf`;
    await storage.save(storageKey, '%PDF-1.4\n%e2e-235\n');
    storageKeys.push(storageKey);

    const doc = await prisma.document.create({
      data: { spaceId: spaceA, title: `${tag} ${title}` },
    });
    createdOutboxDocIds.push(doc.id);

    await prisma.documentAccess.create({
      data: { documentId: doc.id, schoolId: schools.A, targetType: 'school', targetId: schools.A },
    });

    const version = await prisma.documentVersion.create({
      data: {
        documentId: doc.id,
        versionNo: 1,
        storageKey,
        mimeType: 'application/pdf',
        checksum: 'a'.repeat(64),
        status: initialStatus,
      },
    });
    await prisma.processingJob.create({
      data: { versionId: version.id, step: 'ocr', status: 'pending' },
    });
    await prisma.document.update({
      where: { id: doc.id },
      data: { currentVersionId: version.id },
    });

    return { documentId: doc.id, versionId: version.id };
  }

  beforeAll(async () => {
    process.env.RAG_SERVICE_TOKEN = outboundToken;
    process.env.RAG_BACKEND_CALLBACK_TOKEN = callbackToken;
    process.env.RAG_BACKEND_CALLBACK_TOKEN_PREVIOUS = callbackTokenPrevious;
    process.env.RAG_OUTBOX_ENABLED = 'false';

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
    await app.init();

    prisma = app.get(PrismaService);
    tokens = app.get(TokenService);
    storage = app.get(STORAGE_SERVICE);

    for (const role of await prisma.role.findMany()) {
      roleIds[role.name] = role.id;
    }

    schools.A = (await prisma.school.create({ data: { name: `Test E2E CB235 School A ${stamp}` } })).id;
    schools.B = (await prisma.school.create({ data: { name: `Test E2E CB235 School B ${stamp}` } })).id;
    spaceA = (await prisma.space.create({ data: { schoolId: schools.A, name: `${tag} Space`, language: 'fr' } })).id;

    for (const [key, schoolKey, roleName] of [
      ['AdminA', 'A', 'SCHOOL_ADMIN'],
      ['ManagerA', 'A', 'CONTENT_MANAGER'],
      ['StudentA', 'A', 'STUDENT'],
      ['ManagerB', 'B', 'CONTENT_MANAGER'],
    ] as const) {
      const created = await prisma.user.create({
        data: {
          email: `e2e-235-${key.toLowerCase()}-${stamp}@school.edu`,
          fullName: key,
          status: 'ACTIVE',
        },
      });
      await prisma.userAssignment.create({
        data: { userId: created.id, schoolId: schools[schoolKey], roleId: roleIds[roleName] },
      });
      userIds[key] = created.id;
    }
  });

  afterAll(async () => {
    if (createdOutboxDocIds.length > 0) {
      await prisma.documentOutboxEvent.deleteMany({
        where: { documentId: { in: createdOutboxDocIds } },
      });
    }
    await prisma.user.deleteMany({ where: { email: { contains: `-${stamp}@school.edu` } } });
    await prisma.school.deleteMany({ where: { name: { contains: `CB235 School` } } });
    for (const key of storageKeys) {
      await storage.delete(key).catch(() => undefined);
    }
    await app.close();

    process.env.RAG_SERVICE_TOKEN = envBackup.RAG_SERVICE_TOKEN;
    process.env.RAG_BACKEND_CALLBACK_TOKEN = envBackup.RAG_BACKEND_CALLBACK_TOKEN;
    process.env.RAG_BACKEND_CALLBACK_TOKEN_PREVIOUS = envBackup.RAG_BACKEND_CALLBACK_TOKEN_PREVIOUS;
    process.env.RAG_OUTBOX_ENABLED = envBackup.RAG_OUTBOX_ENABLED;
  });

  it('rejects unauthenticated requests, user JWTs, and outbound service token with 401', async () => {
    const { documentId, versionId } = await seedDocument('Auth Check');
    const payload = {
      contractVersion: '1.0',
      requestId: 'req-auth-check',
      jobId: 'job-auth-1',
      documentId,
      versionId,
      status: 'ocr',
    };

    await postCallback(versionId, payload, null).expect(401);
    await postCallback(versionId, payload, outboundToken).expect(401);

    const adminJwt = (await tokens.issueAccessToken(userIds.AdminA)).accessToken;
    const managerJwt = (await tokens.issueAccessToken(userIds.ManagerA)).accessToken;
    const studentJwt = (await tokens.issueAccessToken(userIds.StudentA)).accessToken;
    await postCallback(versionId, payload, adminJwt).expect(401);
    await postCallback(versionId, payload, managerJwt).expect(401);
    await postCallback(versionId, payload, studentJwt).expect(401);

    // Unsupported contract version header is rejected with 400 even with valid callback token.
    await postCallback(versionId, payload, callbackToken, { 'X-Orvia-Contract-Version': '9.9' }).expect(400);
  });

  it('walks ocr -> segmentation -> indexing -> available, stores telemetry, and notifies mobile sync', async () => {
    const { documentId, versionId } = await seedDocument('Telemetry Flow');
    const jobId = `job-${stamp}`;

    const ocrRes = await postCallback(
      versionId,
      {
        contractVersion: '1.0',
        requestId: 'req-235-1',
        jobId,
        documentId,
        versionId,
        status: 'ocr',
        durationMs: 125.4,
        ocrConfidence: 0.91,
        pageCount: 8,
      },
      callbackToken,
      { 'X-Orvia-Contract-Version': '1.0', 'X-Request-Id': 'req-235-1' },
    ).expect(200);
    expect(ocrRes.body).toMatchObject({ from: 'pending', status: 'ocr' });

    // Previous rotation token also works smoothly during key rollover.
    await postCallback(
      versionId,
      {
        contractVersion: '1.0',
        requestId: 'req-235-2',
        jobId,
        documentId,
        versionId,
        status: 'segmentation',
        durationMs: 240.8,
        ocrConfidence: 0.91,
        pageCount: 8,
        chunkCount: 31,
      },
      callbackTokenPrevious,
    ).expect(200);

    await postCallback(
      versionId,
      {
        contractVersion: '1.0',
        requestId: 'req-235-3',
        jobId,
        documentId,
        versionId,
        status: 'indexing',
        durationMs: 390,
        ocrConfidence: 0.91,
        pageCount: 8,
        chunkCount: 31,
      },
      callbackToken,
    ).expect(200);

    // While still indexing, readers cannot list it; portal managers see current progress + metrics.
    const studentListBefore = await http()
      .get('/documents')
      .query({ q: tag, limit: 100 })
      .set('Authorization', await userBearer(userIds.StudentA))
      .expect(200);
    expect(studentListBefore.body.data.map((d: { id: string }) => d.id)).not.toContain(documentId);

    const availableRes = await postCallback(
      versionId,
      {
        contractVersion: '1.0',
        requestId: 'req-235-4',
        jobId,
        documentId,
        versionId,
        status: 'available',
        durationMs: 512.7,
        ocrConfidence: 0.91,
        pageCount: 8,
        chunkCount: 31,
      },
      callbackToken,
    ).expect(200);
    expect(availableRes.body).toMatchObject({ from: 'indexing', status: 'available', readersNotified: 1 });

    // Portal status view reflects available status and all persisted metrics immediately.
    const statusView = await http()
      .get(`/documents/${documentId}/status`)
      .set('Authorization', await userBearer(userIds.ManagerA))
      .expect(200);
    expect(statusView.body.currentVersion).toMatchObject({
      id: versionId,
      status: 'available',
      statusError: null,
    });
    expect(statusView.body.steps[0]).toMatchObject({
      status: 'completed',
      step: 'indexing',
      durationMs: 513,
      ocrConfidence: 0.91,
      pageCount: 8,
      chunkCount: 31,
      error: null,
    });

    // Version list pageCount and mobile reader list + syncChanges updated cleanly.
    const versionsView = await http()
      .get(`/documents/${documentId}/versions`)
      .set('Authorization', await userBearer(userIds.ManagerA))
      .expect(200);
    expect(versionsView.body[0].pageCount).toBe(8);

    const studentListAfter = await http()
      .get('/documents')
      .query({ q: tag, limit: 100 })
      .set('Authorization', await userBearer(userIds.StudentA))
      .expect(200);
    expect(studentListAfter.body.data.map((d: { id: string }) => d.id)).toContain(documentId);
  });

  it('rejects out-of-order transitions and lets managers inspect errors and retry failed versions', async () => {
    const { documentId, versionId } = await seedDocument('Retry Flow');

    // Cannot jump pending -> indexing directly.
    await postCallback(versionId, {
      contractVersion: '1.0',
      jobId: 'job-err-1',
      documentId,
      versionId,
      status: 'indexing',
    }).expect(409);

    // Mismatched body versionId or documentId rejected cleanly.
    await postCallback(versionId, {
      contractVersion: '1.0',
      jobId: 'job-err-1',
      documentId,
      versionId: randomUUID(),
      status: 'ocr',
    }).expect(400);
    await postCallback(versionId, {
      contractVersion: '1.0',
      jobId: 'job-err-1',
      documentId: randomUUID(),
      versionId,
      status: 'ocr',
    }).expect(400);

    // Move to ocr then fail with safe error message.
    await postCallback(versionId, {
      contractVersion: '1.0',
      jobId: 'job-err-1',
      documentId,
      versionId,
      status: 'ocr',
      durationMs: 90,
      pageCount: 4,
      ocrConfidence: 0.45,
    }).expect(200);

    await postCallback(versionId, {
      contractVersion: '1.0',
      jobId: 'job-err-1',
      documentId,
      versionId,
      status: 'error',
      durationMs: 140,
      pageCount: 4,
      ocrConfidence: 0.45,
      reason: '[CORRUPT_PDF] Unable to decode page 2',
    }).expect(200);

    const statusErr = await http()
      .get(`/documents/${documentId}/status`)
      .set('Authorization', await userBearer(userIds.ManagerA))
      .expect(200);
    expect(statusErr.body.currentVersion).toMatchObject({
      status: 'error',
      statusError: '[CORRUPT_PDF] Unable to decode page 2',
    });

    // Readers cannot retry; managers from other schools cannot retry.
    await http()
      .post(`/documents/versions/${versionId}/retry`)
      .set('Authorization', await userBearer(userIds.StudentA))
      .expect(403);
    await http()
      .post(`/documents/versions/${versionId}/retry`)
      .set('Authorization', await userBearer(userIds.ManagerB))
      .expect(403);

    // Manager retries failed version -> error -> pending, fresh ProcessingJob + transactional outbox event.
    const retryRes = await http()
      .post(`/documents/versions/${versionId}/retry`)
      .set('Authorization', await userBearer(userIds.ManagerA))
      .expect(202);
    expect(retryRes.body).toMatchObject({
      documentId,
      versionId,
      from: 'error',
      status: 'pending',
    });
    expect(retryRes.body.outboxEventId).toBeTruthy();

    // Retrying while already pending returns 409 Conflict.
    await http()
      .post(`/documents/${documentId}/retry`)
      .set('Authorization', await userBearer(userIds.ManagerA))
      .expect(409);

    const outboxEvent = await prisma.documentOutboxEvent.findUniqueOrThrow({
      where: { id: retryRes.body.outboxEventId },
    });
    expect(outboxEvent.eventType).toBe('version.retried');
    expect(outboxEvent.action).toBe('index');

    // Retried version progresses cleanly to available.
    for (const nextStatus of ['segmentation', 'indexing', 'available'] as const) {
      await postCallback(versionId, {
        contractVersion: '1.0',
        jobId: 'job-err-2',
        documentId,
        versionId,
        status: nextStatus,
        durationMs: nextStatus === 'available' ? 320 : 120,
        pageCount: 4,
        chunkCount: 15,
      }).expect(200);
    }

    const statusAfterRetry = await http()
      .get(`/documents/${documentId}/status`)
      .set('Authorization', await userBearer(userIds.ManagerA))
      .expect(200);
    expect(statusAfterRetry.body.currentVersion).toMatchObject({ status: 'available', statusError: null });
    expect(statusAfterRetry.body.steps).toHaveLength(2);
    expect(statusAfterRetry.body.steps[0].status).toBe('failed');
    expect(statusAfterRetry.body.steps[1]).toMatchObject({ status: 'completed', chunkCount: 15 });
  });
});
