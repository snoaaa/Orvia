import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { TokenService } from '../src/auth/services/token.service.js';
import { PrismaService } from '../src/database/prisma.service.js';
import { DocumentOutboxDispatcher, SpaceIndexingTriggerService } from '../src/documents/outbox/index.js';
import { AuditService } from '../src/audit/services/audit.service.js';
import { STORAGE_SERVICE } from '../src/storage/storage.constants.js';
import type { StorageService } from '../src/storage/storage.service.js';

interface RecordedIngestCall {
  method: string | undefined;
  url: string | undefined;
  headers: IncomingMessage['headers'];
  body: Record<string, unknown>;
}

const VALID_PDF_BUFFER = Buffer.from(
  '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Count 1/Kids[3 0 R]>>endobj\n3 0 obj<</Type/Page/MediaBox[0 0 612 792]/Parent 2 0 R>>endobj\nxref\n0 4\n0000000000 65535 f \ntrailer<</Size 4/Root 1 0 R>>\nstartxref\n0\n%%EOF',
);

// Valid 1x1 PNG buffer matching magic bytes
const VALID_PNG_BUFFER = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

const ALLOWED_PAYLOAD_KEYS = [
  'accessRules',
  'action',
  'checksum',
  'contractVersion',
  'documentId',
  'idempotencyKey',
  'languageHint',
  'mimeType',
  'requestId',
  'schoolId',
  'spaceId',
  'storageKey',
  'versionId',
  'versionNo',
];

async function waitFor<T>(fn: () => Promise<T>, predicate: (value: T) => boolean, timeoutMs = 6000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last = await fn();
  while (!predicate(last)) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for condition; last=${JSON.stringify(last)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
    last = await fn();
  }
  return last;
}

describe('Transactional Document Lifecycle Outbox (e2e) (#223)', () => {
  const stamp = Date.now();
  const stubToken = `outbox-e2e-token-${stamp}`;
  const recordedCalls: RecordedIngestCall[] = [];
  const seenIdempotencyKeys = new Set<string>();
  let stubStatusCode = 202;
  let stubServer: Server;
  let stubUrl = '';

  const savedEnv = {
    RAG_URL: process.env.RAG_URL,
    RAG_SERVICE_TOKEN: process.env.RAG_SERVICE_TOKEN,
    RAG_OUTBOX_ENABLED: process.env.RAG_OUTBOX_ENABLED,
    RAG_OUTBOX_POLL_INTERVAL_MS: process.env.RAG_OUTBOX_POLL_INTERVAL_MS,
    RAG_OUTBOX_LEASE_TIMEOUT_MS: process.env.RAG_OUTBOX_LEASE_TIMEOUT_MS,
  };

  let app: INestApplication<App>;
  let prisma: PrismaService;
  let tokens: TokenService;
  let storage: StorageService;
  let dispatcher: DocumentOutboxDispatcher;

  let schoolId = '';
  let spaceId = '';
  let secondSpaceId = '';
  let frenchSpaceId = '';
  let managerId = '';
  let readerId = '';
  const storageKeys: string[] = [];

  const http = () => request(app.getHttpServer());
  const bearer = async () => `Bearer ${(await tokens.issueAccessToken(managerId)).accessToken}`;
  const callsForSchool = () => recordedCalls.filter((call) => call.body.schoolId === schoolId);

  async function bootNestApp(): Promise<INestApplication<App>> {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    const nestApp = moduleFixture.createNestApplication();
    nestApp.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        transform: true,
        forbidNonWhitelisted: true,
      }),
    );
    await nestApp.init();
    return nestApp;
  }

  beforeAll(async () => {
    stubServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        recordedCalls.push({
          method: req.method,
          url: req.url,
          headers: req.headers,
          body,
        });

        if (stubStatusCode >= 400) {
          res.statusCode = stubStatusCode;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ detail: 'RAG temporarily unavailable' }));
          return;
        }

        const key = typeof body.idempotencyKey === 'string' ? body.idempotencyKey : '';
        const deduplicated = seenIdempotencyKeys.has(key);
        seenIdempotencyKeys.add(key);

        res.statusCode = stubStatusCode;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            contractVersion: '1.0',
            requestId: body.requestId ?? null,
            jobId: `job-${randomUUID().slice(0, 8)}`,
            documentId: body.documentId,
            versionId: body.versionId,
            status: 'pending',
            deduplicated,
            acceptedAt: new Date().toISOString(),
          }),
        );
      });
    });

    await new Promise<void>((resolve) => {
      stubServer.listen(0, '127.0.0.1', () => {
        const address = stubServer.address();
        if (!address || typeof address === 'string') {
          throw new Error('Failed to bind stub RAG HTTP server');
        }
        stubUrl = `http://127.0.0.1:${address.port}`;
        resolve();
      });
    });

    process.env.RAG_URL = stubUrl;
    process.env.RAG_SERVICE_TOKEN = stubToken;
    process.env.RAG_OUTBOX_ENABLED = 'true';
    process.env.RAG_OUTBOX_POLL_INTERVAL_MS = '60000';
    process.env.RAG_OUTBOX_LEASE_TIMEOUT_MS = '50';

    app = await bootNestApp();
    prisma = app.get(PrismaService);
    tokens = app.get(TokenService);
    storage = app.get(STORAGE_SERVICE);
    dispatcher = app.get(DocumentOutboxDispatcher);

    const managerRole = await prisma.role.findFirstOrThrow({
      where: { name: 'CONTENT_MANAGER' },
    });
    const studentRole = await prisma.role.findFirstOrThrow({
      where: { name: 'STUDENT' },
    });
    const school = await prisma.school.create({
      data: { name: `Test E2E Outbox School ${stamp}` },
    });
    schoolId = school.id;

    const space1 = await prisma.space.create({
      data: { schoolId, name: `Outbox Space One ${stamp}` },
    });
    spaceId = space1.id;

    const space2 = await prisma.space.create({
      data: { schoolId, name: `Outbox Space Two ${stamp}` },
    });
    secondSpaceId = space2.id;

    const frSpace = await prisma.space.create({
      data: { schoolId, name: `Outbox French Space ${stamp}`, language: 'fr' },
    });
    frenchSpaceId = frSpace.id;

    const manager = await prisma.user.create({
      data: {
        email: `e2e-outbox-mgr-${stamp}@school.edu`,
        fullName: 'Outbox Tester',
        status: 'ACTIVE',
      },
    });
    managerId = manager.id;
    await prisma.userAssignment.create({
      data: { userId: managerId, schoolId, roleId: managerRole.id },
    });

    const reader = await prisma.user.create({
      data: {
        email: `e2e-outbox-reader-${stamp}@school.edu`,
        fullName: 'Outbox Reader',
        status: 'ACTIVE',
      },
    });
    readerId = reader.id;
    await prisma.userAssignment.create({
      data: { userId: readerId, schoolId, roleId: studentRole.id },
    });

    // Drain any pre-existing pending rows left in shared DB by earlier unrelated E2E files.
    await dispatcher.drainPending();
  });

  afterAll(async () => {
    await app?.close().catch(() => undefined);
    await new Promise<void>((resolve) => stubServer?.close(() => resolve()));

    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }

    if (prisma && schoolId) {
      for (const key of storageKeys) {
        await storage.delete(key).catch(() => undefined);
      }
      // Best-effort DB cleanup on fresh Prisma client if app was already closed.
      const cleanupPrisma = new PrismaService();
      await cleanupPrisma.onModuleInit();
      await cleanupPrisma.documentOutboxEvent.deleteMany({ where: { schoolId } });
      await cleanupPrisma.user.deleteMany({ where: { email: { contains: `e2e-outbox-mgr-${stamp}` } } });
      await cleanupPrisma.user.deleteMany({ where: { email: { contains: `e2e-outbox-reader-${stamp}` } } });
      await cleanupPrisma.school.deleteMany({ where: { id: schoolId } });
      await cleanupPrisma.onModuleDestroy();
    }
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    recordedCalls.length = 0;
    stubStatusCode = 202;
  });

  it('publishes and dispatches all 6 document lifecycle events atomically with contract headers & payloads', async () => {
    const auth = await bearer();

    // 1a. Upload PDF -> version.uploaded (index)
    const uploadPdfRes = await http()
      .post(`/documents/spaces/${spaceId}/upload`)
      .set('Authorization', auth)
      .set('X-Request-Id', `trace-pdf-${stamp}`)
      .attach('file', VALID_PDF_BUFFER, { filename: 'syllabus.pdf', contentType: 'application/pdf' })
      .field('title', 'Outbox Syllabus PDF');
    expect(uploadPdfRes.status).toBe(201);
    const pdfDocId = uploadPdfRes.body.id as string;
    const pdfVer1Id = uploadPdfRes.body.currentVersion.id as string;
    storageKeys.push(uploadPdfRes.body.currentVersion.storageKey as string);

    // 1b. Upload Image -> version.uploaded (index)
    const uploadImgRes = await http()
      .post(`/documents/spaces/${spaceId}/upload-image`)
      .set('Authorization', auth)
      .set('X-Request-Id', `trace-img-${stamp}`)
      .attach('file', VALID_PNG_BUFFER, { filename: 'diagram.png', contentType: 'image/png' })
      .field('title', 'Outbox Diagram PNG');
    expect(uploadImgRes.status).toBe(201);
    const imgDocId = uploadImgRes.body.id as string;
    storageKeys.push(uploadImgRes.body.currentVersion.storageKey as string);

    // 2. Change access rules (publish) -> document.access_changed (update_access)
    const publishRes = await http()
      .post(`/documents/${pdfDocId}/access`)
      .set('Authorization', auth)
      .set('X-Request-Id', `trace-pub-${stamp}`)
      .send({ rules: [{ type: 'school', id: schoolId }] });
    expect(publishRes.status).toBe(201);

    // 3. Replace version -> version.replaced (reindex) carrying existing accessRules snapshot
    const replaceRes = await http()
      .post(`/documents/${pdfDocId}/replace`)
      .set('Authorization', auth)
      .set('X-Request-Id', `trace-rep-${stamp}`)
      .attach('file', Buffer.concat([VALID_PDF_BUFFER, Buffer.from('\n% v2')]), {
        filename: 'syllabus-v2.pdf',
        contentType: 'application/pdf',
      });
    expect(replaceRes.status).toBe(201);
    const pdfVer2Id = replaceRes.body.currentVersion.id as string;
    storageKeys.push(replaceRes.body.currentVersion.storageKey as string);

    // 4. Unpublish document (replace access rules with []) -> document.unpublished (delete)
    const unpubRes = await http()
      .put(`/documents/${pdfDocId}/access`)
      .set('Authorization', auth)
      .set('X-Request-Id', `trace-unpub-${stamp}`)
      .send({ rules: [] });
    expect(unpubRes.status).toBe(200);

    // 5. Soft-delete PDF document -> document.deleted (delete)
    const deleteDocRes = await http()
      .delete(`/documents/${pdfDocId}`)
      .set('Authorization', auth)
      .set('X-Request-Id', `trace-del-${stamp}`);
    expect(deleteDocRes.status).toBe(200);

    // 6. Soft-delete space containing imgDoc -> space.deleted (delete)
    const deleteSpaceRes = await http()
      .delete(`/documents/spaces/${spaceId}`)
      .set('Authorization', auth)
      .set('X-Request-Id', `trace-space-del-${stamp}`);
    expect(deleteSpaceRes.status).toBe(204);

    // Wait for all 7 outbox events to finish dispatching and verify DB rows are processed
    const rows = await waitFor(
      () =>
        prisma.documentOutboxEvent.findMany({
          where: { schoolId },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        }),
      (list) => list.length === 7 && list.every((r) => r.status === 'processed'),
    );

    expect(rows.map((r) => r.eventType)).toEqual([
      'version.uploaded',
      'version.uploaded',
      'document.access_changed',
      'version.replaced',
      'document.unpublished',
      'document.deleted',
      'space.deleted',
    ]);

    // Verify all 7 HTTP deliveries for this test school hit POST /internal/v1/ingest with strict auth, contract & payload keys
    const schoolCalls = callsForSchool();
    expect(schoolCalls).toHaveLength(7);
    for (const call of schoolCalls) {
      expect(call.method).toBe('POST');
      expect(call.url).toBe('/internal/v1/ingest');
      expect(call.headers.authorization).toBe(`Bearer ${stubToken}`);
      expect(call.headers['x-orvia-contract-version']).toBe('1.0');
      expect(Object.keys(call.body).sort()).toEqual(ALLOWED_PAYLOAD_KEYS);
    }

    const byEventType = (type: string) => schoolCalls.find((c) => c.headers['x-orvia-event-type'] === type)!;
    expect(byEventType('document.access_changed').body).toMatchObject({
      action: 'update_access',
      requestId: `trace-pub-${stamp}`,
      documentId: pdfDocId,
      versionId: pdfVer1Id,
      versionNo: 1,
      accessRules: [{ type: 'school', targetId: schoolId }],
    });
    expect(byEventType('version.replaced').body).toMatchObject({
      action: 'reindex',
      requestId: `trace-rep-${stamp}`,
      documentId: pdfDocId,
      versionId: pdfVer2Id,
      versionNo: 2,
      accessRules: [{ type: 'school', targetId: schoolId }],
    });
    expect(byEventType('document.unpublished').body).toMatchObject({
      action: 'delete',
      requestId: `trace-unpub-${stamp}`,
      documentId: pdfDocId,
      accessRules: [],
    });
    expect(byEventType('document.deleted').body).toMatchObject({
      action: 'delete',
      requestId: `trace-del-${stamp}`,
      documentId: pdfDocId,
      versionId: pdfVer2Id,
      versionNo: 2,
    });
    expect(byEventType('space.deleted').body).toMatchObject({
      action: 'delete',
      requestId: `trace-space-del-${stamp}`,
      spaceId,
      documentId: imgDocId,
    });
  });

  it('leaves zero outbox events when a document transaction rolls back', async () => {
    const auth = await bearer();
    const beforeCount = await prisma.documentOutboxEvent.count({ where: { schoolId } });

    // Force a DB error mid-transaction right after the outbox row is written inside tx
    const realTransaction = prisma.$transaction.bind(prisma);
    vi.spyOn(prisma, '$transaction').mockImplementationOnce(async (fn: any, options?: any) =>
      realTransaction(async (tx: any) => {
        const spyTx = new Proxy(tx, {
          get(target, prop, receiver) {
            if (prop === 'documentOutboxEvent') {
              return {
                create: async (args: any) => {
                  await target.documentOutboxEvent.create(args);
                  throw new Error('Simulated mid-transaction DB failure after outbox insert');
                },
              };
            }
            return Reflect.get(target, prop, receiver);
          },
        });
        return fn(spyTx);
      }, options),
    );

    const res = await http()
      .post(`/documents/spaces/${secondSpaceId}/upload`)
      .set('Authorization', auth)
      .attach('file', Buffer.concat([VALID_PDF_BUFFER, Buffer.from('\n% rollback test')]), {
        filename: 'rollback.pdf',
        contentType: 'application/pdf',
      })
      .field('title', 'Rollback Doc');

    expect(res.status).toBe(500);

    const afterCount = await prisma.documentOutboxEvent.count({ where: { schoolId } });
    const docCount = await prisma.document.count({ where: { spaceId: secondSpaceId } });
    expect(afterCount).toBe(beforeCount);
    expect(docCount).toBe(0);
    expect(callsForSchool()).toHaveLength(0);
  });

  it('leaves zero outbox events when an access-change transaction rolls back', async () => {
    const auth = await bearer();
    const uploadRes = await http()
      .post(`/documents/spaces/${secondSpaceId}/upload`)
      .set('Authorization', auth)
      .attach('file', Buffer.concat([VALID_PDF_BUFFER, Buffer.from('\n% access rollback')]), {
        filename: 'access-rollback.pdf',
        contentType: 'application/pdf',
      })
      .field('title', 'Access Rollback Doc');
    expect(uploadRes.status).toBe(201);
    const docId = uploadRes.body.id as string;
    storageKeys.push(uploadRes.body.currentVersion.storageKey as string);

    await waitFor(
      () =>
        prisma.documentOutboxEvent.findMany({
          where: { documentId: docId },
        }),
      (rows) => rows.length === 1 && rows[0].status === 'processed',
    );
    recordedCalls.length = 0;

    // Force failure inside DocumentAccessService's transaction when recording the audit event
    const auditService = app.get(AuditService);
    vi.spyOn(auditService, 'record').mockRejectedValueOnce(new Error('Simulated audit failure mid-tx'));

    const res = await http()
      .post(`/documents/${docId}/access`)
      .set('Authorization', auth)
      .send({ rules: [{ type: 'school', id: schoolId }] });
    expect(res.status).toBe(500);

    const accessEvents = await prisma.documentOutboxEvent.findMany({
      where: { documentId: docId, eventType: 'document.access_changed' },
    });
    const ruleCount = await prisma.documentAccess.count({ where: { documentId: docId } });
    expect(accessEvents).toHaveLength(0);
    expect(ruleCount).toBe(0);
    expect(callsForSchool()).toHaveLength(0);
  });

  it('resends unprocessed and crashed-lease events once across an API restart without duplicate harm', async () => {
    const auth = await bearer();

    // Put RAG down (503) so the upload commits to MySQL + outbox, while RAG fails first attempt.
    stubStatusCode = 503;

    const uploadRes = await http()
      .post(`/documents/spaces/${secondSpaceId}/upload`)
      .set('Authorization', auth)
      .set('X-Request-Id', `trace-restart-${stamp}`)
      .attach('file', Buffer.concat([VALID_PDF_BUFFER, Buffer.from('\n% restart test')]), {
        filename: 'restart.pdf',
        contentType: 'application/pdf',
      })
      .field('title', 'Restart Recovery Doc');
    expect(uploadRes.status).toBe(201);
    const restartDocId = uploadRes.body.id as string;
    storageKeys.push(uploadRes.body.currentVersion.storageKey as string);

    const pendingRow = await waitFor(
      () =>
        prisma.documentOutboxEvent.findFirst({
          where: { documentId: restartDocId, eventType: 'version.uploaded' },
        }),
      (row) => row !== null && row.attempts >= 1 && row.status === 'pending',
    );
    expect(pendingRow?.lastError).toContain('503');

    // Also insert a second unprocessed event simulating a crash while holding a 'processing' lock
    const crashedIdempotencyKey = `crashed-lease:${restartDocId}:${stamp}`;
    await prisma.documentOutboxEvent.create({
      data: {
        id: randomUUID(),
        eventType: 'document.access_changed',
        action: 'update_access',
        idempotencyKey: crashedIdempotencyKey,
        requestId: `trace-crashed-${stamp}`,
        schoolId,
        spaceId: secondSpaceId,
        documentId: restartDocId,
        versionId: uploadRes.body.currentVersion.id,
        versionNo: 1,
        status: 'processing',
        lockedAt: new Date(Date.now() - 10_000),
        lockedBy: 'dead-pod-1',
        nextAttemptAt: new Date(Date.now() - 10_000),
        payload: {
          contractVersion: '1.0',
          requestId: `trace-crashed-${stamp}`,
          action: 'update_access',
          idempotencyKey: crashedIdempotencyKey,
          schoolId,
          spaceId: secondSpaceId,
          documentId: restartDocId,
          versionId: uploadRes.body.currentVersion.id,
          versionNo: 1,
          storageKey: uploadRes.body.currentVersion.storageKey,
          mimeType: 'application/pdf',
          checksum: uploadRes.body.currentVersion.checksum,
          accessRules: [{ type: 'school', targetId: schoolId }],
        },
      },
    });

    // Make the pending row immediately due, bring RAG back online, and restart the NestJS application
    await prisma.documentOutboxEvent.update({
      where: { id: pendingRow!.id },
      data: { nextAttemptAt: new Date(Date.now() - 1000) },
    });

    await app.close();
    recordedCalls.length = 0;
    stubStatusCode = 202;

    // Boot fresh app instance -> onApplicationBootstrap() immediately recovers & dispatches both once
    app = await bootNestApp();
    prisma = app.get(PrismaService);
    tokens = app.get(TokenService);
    storage = app.get(STORAGE_SERVICE);
    dispatcher = app.get(DocumentOutboxDispatcher);

    const recovered = await waitFor(
      () =>
        prisma.documentOutboxEvent.findMany({
          where: { documentId: restartDocId },
          orderBy: { createdAt: 'asc' },
        }),
      (rows) => rows.length === 2 && rows.every((r) => r.status === 'processed' && r.processedAt !== null),
    );

    // Verify each unprocessed event was resent exactly once after restart
    const restartCalls = callsForSchool().filter((c) => c.body.documentId === restartDocId);
    expect(restartCalls).toHaveLength(2);
    const dispatchedKeys = restartCalls.map((c) => c.body.idempotencyKey);
    expect(dispatchedKeys).toEqual([pendingRow!.idempotencyKey, crashedIdempotencyKey]);
    expect(recovered.map((r) => r.status)).toEqual(['processed', 'processed']);

    // Re-running drainPending() does not re-dispatch already processed events
    const secondSweep = await dispatcher.drainPending();
    expect(secondSweep.claimed).toBe(0);
    expect(callsForSchool().filter((c) => c.body.documentId === restartDocId)).toHaveLength(2);

    // Duplicate HTTP delivery with the same idempotencyKey is safely deduplicated by RAG
    const duplicateRes = await fetch(`${stubUrl}/internal/v1/ingest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${stubToken}`,
        'X-Orvia-Contract-Version': '1.0',
      },
      body: JSON.stringify(recovered[0].payload),
    });
    expect(duplicateRes.status).toBe(202);
    const duplicateJson = (await duplicateRes.json()) as { deduplicated?: boolean };
    expect(duplicateJson.deduplicated).toBe(true);
  });

  it('holds newer same-document events until an older backed-off event succeeds across separate sweeps', async () => {
    const auth = await bearer();
    stubStatusCode = 503;

    const uploadRes = await http()
      .post(`/documents/spaces/${secondSpaceId}/upload`)
      .set('Authorization', auth)
      .set('X-Request-Id', `trace-order-1-${stamp}`)
      .attach('file', Buffer.concat([VALID_PDF_BUFFER, Buffer.from('\n% order test')]), {
        filename: 'order.pdf',
        contentType: 'application/pdf',
      })
      .field('title', 'Causal Order Doc');
    expect(uploadRes.status).toBe(201);
    const docId = uploadRes.body.id as string;
    storageKeys.push(uploadRes.body.currentVersion.storageKey as string);

    const firstPending = await waitFor(
      () => prisma.documentOutboxEvent.findFirst({ where: { documentId: docId, eventType: 'version.uploaded' } }),
      (row) => row !== null && row.status === 'pending' && row.attempts >= 1,
    );
    // Keep the upload in backoff while soft-deleting the document
    await prisma.documentOutboxEvent.update({
      where: { id: firstPending!.id },
      data: { nextAttemptAt: new Date(Date.now() + 60_000) },
    });

    stubStatusCode = 202;
    recordedCalls.length = 0;

    const deleteRes = await http()
      .delete(`/documents/${docId}`)
      .set('Authorization', auth)
      .set('X-Request-Id', `trace-order-2-${stamp}`);
    expect(deleteRes.status).toBe(200);

    // Explicitly trigger a drain sweep: document.deleted MUST NOT jump ahead of backed-off version.uploaded
    const heldSweep = await dispatcher.drainPending();
    expect(heldSweep.processed).toBe(0);
    expect(callsForSchool().filter((c) => c.body.documentId === docId)).toHaveLength(0);

    // Once upload becomes due, first sweep sends version.uploaded, second/drain loop sends document.deleted in order
    await prisma.documentOutboxEvent.update({
      where: { id: firstPending!.id },
      data: { nextAttemptAt: new Date(Date.now() - 1000) },
    });

    await dispatcher.drainPending();
    const docCalls = await waitFor(
      async () => callsForSchool().filter((c) => c.body.documentId === docId),
      (list) => list.length === 2,
    );

    expect(docCalls.map((c) => c.headers['x-orvia-event-type'])).toEqual([
      'version.uploaded',
      'document.deleted',
    ]);
  });

  it('triggers whole-space indexing manually, forwards languageHint & access snapshot, keeps status pending during RAG outage, and catches missed versions on scheduled sweep (#224)', async () => {
    const auth = await bearer();
    const readerToken = `Bearer ${(await tokens.issueAccessToken(readerId)).accessToken}`;
    const triggerService = app.get(SpaceIndexingTriggerService);

    // Upload a document into the French space -> sends languageHint: 'fr' once
    const uploadRes = await http()
      .post(`/documents/spaces/${frenchSpaceId}/upload`)
      .set('Authorization', auth)
      .set('X-Request-Id', `trace-fr-upload-${stamp}`)
      .attach('file', Buffer.concat([VALID_PDF_BUFFER, Buffer.from('\n% fr doc')]), {
        filename: 'cours-fr.pdf',
        contentType: 'application/pdf',
      })
      .field('title', 'Cours Francais');
    expect(uploadRes.status).toBe(201);
    const frDocId = uploadRes.body.id as string;
    const frVerId = uploadRes.body.currentVersion.id as string;
    storageKeys.push(uploadRes.body.currentVersion.storageKey as string);

    // Publish so document has an access rule snapshot, then wait for initial outbox events to process
    const pubRes = await http()
      .post(`/documents/${frDocId}/access`)
      .set('Authorization', auth)
      .send({ rules: [{ type: 'school', id: schoolId }] });
    expect(pubRes.status).toBe(201);

    await waitFor(
      () => prisma.documentOutboxEvent.findMany({ where: { documentId: frDocId } }),
      (rows) => rows.length === 2 && rows.every((r) => r.status === 'processed'),
    );

    const uploadCall = callsForSchool().find(
      (c) => c.body.documentId === frDocId && c.headers['x-orvia-event-type'] === 'version.uploaded',
    )!;
    expect(uploadCall.body.languageHint).toBe('fr');

    // Simulate version already completed ('available'), then trigger manual whole-space reindex -> 202 + resets status to 'pending'
    await prisma.documentVersion.update({
      where: { id: frVerId },
      data: { status: 'available' },
    });

    // Readers without documents:manage are rejected with 403
    const forbiddenRes = await http()
      .post(`/documents/spaces/${frenchSpaceId}/reindex`)
      .set('Authorization', readerToken)
      .send({ scope: 'all' });
    expect(forbiddenRes.status).toBe(403);

    // Invalid body fields are rejected with 400
    const badBodyRes = await http()
      .post(`/documents/spaces/${frenchSpaceId}/reindex`)
      .set('Authorization', auth)
      .send({ scope: 'invalid-scope' });
    expect(badBodyRes.status).toBe(400);

    // Take RAG down cleanly during manual trigger: version becomes 'pending' and stays 'pending' during outage!
    recordedCalls.length = 0;
    stubStatusCode = 503;

    const triggerRes = await http()
      .post(`/documents/spaces/${frenchSpaceId}/reindex`)
      .set('Authorization', auth)
      .set('X-Request-Id', `trace-space-reindex-${stamp}`)
      .send({ scope: 'all' });
    expect(triggerRes.status).toBe(202);
    expect(triggerRes.body).toMatchObject({
      spaceId: frenchSpaceId,
      schoolId,
      languageHint: 'fr',
      scope: 'all',
      triggeredCount: 1,
      triggeredDocumentIds: [frDocId],
      triggeredVersionIds: [frVerId],
    });

    // Version status is reset to pending and stays pending while RAG is returning 503
    const verDuringOutage = await prisma.documentVersion.findUniqueOrThrow({ where: { id: frVerId } });
    expect(verDuringOutage.status).toBe('pending');

    const pendingReindex = await waitFor(
      () => prisma.documentOutboxEvent.findFirst({ where: { documentId: frDocId, eventType: 'space.reindex' } }),
      (row) => row !== null && row.status === 'pending' && row.attempts >= 1,
    );
    expect(pendingReindex!.action).toBe('reindex');

    // Scheduled sweep while outbox is pending MUST NOT duplicate the waiting upload/reindex request
    const sweepWhilePending = await triggerService.runScheduledSweep({ staleBefore: new Date(Date.now() + 1000) });
    expect(sweepWhilePending).toBe(0);

    // Insert an un-outboxed stale pending doc/version simulating missed trigger, verify scheduled sweep recovers ONLY that one
    const missedDoc = await prisma.document.create({
      data: { spaceId: frenchSpaceId, title: 'Missed Scheduled Doc' },
    });
    const missedVer = await prisma.documentVersion.create({
      data: {
        documentId: missedDoc.id,
        versionNo: 1,
        storageKey: `spaces/${frenchSpaceId}/docs/${missedDoc.id}/v1.pdf`,
        mimeType: 'application/pdf',
        checksum: 'e'.repeat(64),
        status: 'pending',
        statusChangedAt: new Date(Date.now() - 120_000),
      },
    });
    await prisma.document.update({ where: { id: missedDoc.id }, data: { currentVersionId: missedVer.id } });

    // Bring RAG back online and run scheduled sweep + drain
    stubStatusCode = 202;
    recordedCalls.length = 0;
    await prisma.documentOutboxEvent.update({
      where: { id: pendingReindex!.id },
      data: { nextAttemptAt: new Date(Date.now() - 1000) },
    });

    const sweepRecovered = await triggerService.runScheduledSweep({ staleBefore: new Date(Date.now() - 30_000) });
    expect(sweepRecovered).toBe(1);

    await dispatcher.drainPending();

    const frCalls = await waitFor(
      async () =>
        callsForSchool().filter(
          (c) => (c.body.documentId === frDocId || c.body.documentId === missedDoc.id) && c.headers['x-orvia-event-type'] === 'space.reindex',
        ),
      (list) => list.length === 2,
    );

    const byDoc = new Map(frCalls.map((c) => [c.body.documentId as string, c.body]));
    expect(byDoc.get(frDocId)).toMatchObject({
      action: 'reindex',
      languageHint: 'fr',
      versionId: frVerId,
      accessRules: [{ type: 'school', targetId: schoolId }],
    });
    expect(byDoc.get(missedDoc.id)).toMatchObject({
      action: 'index',
      languageHint: 'fr',
      versionId: missedVer.id,
      checksum: 'e'.repeat(64),
      accessRules: [],
    });
  });
});
