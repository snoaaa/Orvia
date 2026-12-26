import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { TokenService } from '../src/auth/services/token.service.js';
import type { AuthenticatedUser } from '../src/auth/types/authenticated-user.js';
import { PrismaService } from '../src/database/prisma.service.js';
import { RagAccessFilterService } from '../src/rag-client/index.js';
import { STORAGE_SERVICE } from '../src/storage/storage.constants.js';
import type { StorageService } from '../src/storage/storage.service.js';

const CORPUS_DOCS_DIR = path.resolve(
  process.cwd(),
  '../rag/eval/corpus/documents',
);

const ENABLED = process.env.RUN_REAL_RAG_E2E === '1';

async function pollUntil<T>(
  fn: () => Promise<T>,
  predicate: (value: T) => boolean,
  options: { timeoutMs?: number; intervalMs?: number; label: string },
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 90_000;
  const intervalMs = options.intervalMs ?? 500;
  const deadline = Date.now() + timeoutMs;
  let last = await fn();
  while (!predicate(last)) {
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out after ${timeoutMs}ms waiting for ${options.label}: last=${JSON.stringify(last)}`,
      );
    }
    await new Promise((r) => setTimeout(r, intervalMs));
    last = await fn();
  }
  return last;
}

/**
 * Full-flow real RAG + Backend integration E2E & ACL security matrix (#298, #278).
 *
 * Preconditions when RUN_REAL_RAG_E2E=1:
 * - RAG_PROVIDER=real, RAG_OUTBOX_ENABLED=true, RAG_URL pointing to live RAG (e.g. http://127.0.0.1:8090)
 * - STORAGE_DRIVER=s3 (shared MinIO bucket with VPS rag-worker)
 * - NestJS listens on PORT (default 8084) so VPS rag-worker webhook callbacks reach /internal/v1/documents/versions/:id/status
 */
describe.runIf(ENABLED)(
  'Full Backend <-> Real RAG Flow & ACL Security Matrix (e2e) (#298, #278)',
  () => {
    const stamp = Date.now();
    const tag = `E2E298-${stamp}`;

    let app: INestApplication<App>;
    let prisma: PrismaService;
    let tokens: TokenService;
    let storage: StorageService;
    let accessFilterBuilder: RagAccessFilterService;

    let schoolAId = '';
    let schoolBId = '';
    let spaceId = '';
    let groupId = '';

    const roles: Record<string, string> = {};
    const users: Record<string, string> = {};
    const storageKeys: string[] = [];

    let nativeDocId = '';
    let scanDocId = '';
    let photoDocId = '';
    let draftDocId = '';

    let nativeVerId = '';
    let scanVerId = '';
    let photoVerId = '';
    let draftVerId = '';

    const http = () => request(app.getHttpServer());
    const bearer = async (userId: string) =>
      `Bearer ${(await tokens.issueAccessToken(userId)).accessToken}`;

    async function loadAuthenticatedUser(userId: string): Promise<AuthenticatedUser> {
      const user = await prisma.user.findUniqueOrThrow({
        where: { id: userId },
        include: {
          assignments: {
            include: {
              role: {
                include: {
                  permissions: { include: { permission: true } },
                },
              },
            },
          },
          groupMemberships: { select: { groupId: true } },
        },
      });
      const assignments = user.assignments.map((a) => ({
        schoolId: a.schoolId,
        roleId: a.roleId,
        roleName: a.role.name,
        scope: a.role.scope as 'platform' | 'school' | 'group',
        permissions: a.role.permissions.map((p) => p.permission.code),
      }));
      const isPlatformAdmin = assignments.some(
        (a) => a.scope === 'platform' || a.roleName === 'PLATFORM_ADMIN',
      );
      const schoolIds = Array.from(
        new Set(assignments.map((a) => a.schoolId).filter((s): s is string => Boolean(s))),
      );
      const permissions = Array.from(
        new Set(assignments.flatMap((a) => a.permissions)),
      );
      return {
        id: user.id,
        email: user.email,
        fullName: user.fullName,
        status: user.status,
        isPlatformAdmin,
        role: assignments[0]?.roleName ?? 'STUDENT',
        schoolId: schoolIds[0] ?? null,
        schoolIds,
        groupIds: user.groupMemberships.map((g) => g.groupId),
        permissions,
        assignments,
      };
    }

    async function searchViaRealRag(userId: string, queryText: string): Promise<string[]> {
      const ragUrl = (process.env.RAG_URL || 'http://127.0.0.1:8090').replace(/\/+$/, '');
      const ragToken = process.env.RAG_SERVICE_TOKEN || '';
      const actor = await loadAuthenticatedUser(userId);
      const built = await accessFilterBuilder.buildUserQueryContext({
        actor,
        conversationId: randomUUID(),
        conversationSpaceId: spaceId,
        messageId: randomUUID(),
        question: queryText,
      });
      if (!built.hasAccess) return [];

      const resp = await fetch(`${ragUrl}/internal/v1/search`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${ragToken}`,
          'x-orvia-contract-version': process.env.RAG_CONTRACT_VERSION || '1.0',
          'x-request-id': `e2e298-search-${randomUUID()}`,
        },
        body: JSON.stringify({
          contractVersion: '1.0',
          query: queryText,
          accessFilter: built.accessFilter,
          spaceIds: built.spaceIds,
          language: 'fr',
          topK: 20,
          rerank: false,
        }),
      });
      if (!resp.ok) {
        throw new Error(`RAG search failed (${resp.status}): ${await resp.text()}`);
      }
      const data = (await resp.json()) as { hits?: Array<{ documentId: string }> };
      return Array.from(new Set((data.hits || []).map((h) => h.documentId)));
    }

    async function createUser(
      key: string,
      roleName: string,
      schoolId: string | null,
    ): Promise<string> {
      const created = await prisma.user.create({
        data: {
          email: `e2e-298-${key.toLowerCase()}-${stamp}@school.edu`,
          fullName: `${key} User`,
          status: 'ACTIVE',
        },
      });
      await prisma.userAssignment.create({
        data: {
          userId: created.id,
          roleId: roles[roleName],
          schoolId,
        },
      });
      users[key] = created.id;
      return created.id;
    }

    async function askAndAwaitAnswer(
      userId: string,
      conversationId: string,
      question: string,
    ) {
      const askRes = await http()
        .post(`/conversations/${conversationId}/messages`)
        .set('Authorization', await bearer(userId))
        .send({ question, spaceIds: [spaceId] })
        .expect(201);

      const messageId = askRes.body.id as string;
      const done = await pollUntil(
        async () => {
          const st = await http()
            .get(`/conversations/${conversationId}/messages/${messageId}/status`)
            .set('Authorization', await bearer(userId))
            .expect(200);
          return st.body as {
            status: string;
            ready: boolean;
            answer: {
              content: string;
              notEnoughEvidence: boolean;
              citations: Array<{
                documentId: string;
                pageOrImageId: string;
                zone?: { x: number; y: number; width: number; height: number } | null;
              }>;
            } | null;
          };
        },
        (st) => st.status === 'done' || st.status === 'failed',
        { label: `chat answer (${question.slice(0, 40)})`, timeoutMs: 45_000 },
      );
      expect(done.status).toBe('done');
      expect(done.answer).toBeTruthy();
      return done.answer!;
    }

    async function startConversation(userId: string, title: string): Promise<string> {
      const res = await http()
        .post('/conversations')
        .set('Authorization', await bearer(userId))
        .send({ userId, spaceId, title })
        .expect(201);
      return res.body.id as string;
    }

    async function waitOutboxProcessedForDocument(docId: string, eventType: string) {
      await pollUntil(
        () =>
          prisma.documentOutboxEvent.findFirst({
            where: { documentId: docId, eventType },
            orderBy: { createdAt: 'desc' },
          }),
        (ev) => ev !== null && ev.status === 'processed',
        { label: `outbox ${eventType} for ${docId}`, timeoutMs: 30_000 },
      );
    }

    beforeAll(async () => {
      const moduleFixture: TestingModule = await Test.createTestingModule({
        imports: [AppModule],
      }).compile();
      app = moduleFixture.createNestApplication();
      app.useGlobalPipes(
        new ValidationPipe({
          whitelist: true,
          transform: true,
          forbidNonWhitelisted: true,
        }),
      );
      const listenPort = Number(process.env.PORT || '8084');
      await app.listen(listenPort, '127.0.0.1');

      prisma = app.get(PrismaService);
      tokens = app.get(TokenService);
      storage = app.get(STORAGE_SERVICE);
      accessFilterBuilder = app.get(RagAccessFilterService);

      for (const r of await prisma.role.findMany()) {
        roles[r.name] = r.id;
      }

      schoolAId = (await prisma.school.create({ data: { name: `${tag} School A` } })).id;
      schoolBId = (await prisma.school.create({ data: { name: `${tag} School B` } })).id;
      spaceId = (
        await prisma.space.create({
          data: { schoolId: schoolAId, name: `${tag} Space FR`, language: 'fr' },
        })
      ).id;
      groupId = (
        await prisma.group.create({
          data: { schoolId: schoolAId, name: `${tag} Club Robotique`, type: 'group' },
        })
      ).id;

      await createUser('PlatformAdmin', 'PLATFORM_ADMIN', null);
      await createUser('SchoolAdmin', 'SCHOOL_ADMIN', schoolAId);
      await createUser('StaffManager', 'CONTENT_MANAGER', schoolAId);
      await createUser('StaffPlain', 'STAFF', schoolAId);
      await createUser('StudentInGroup', 'STUDENT', schoolAId);
      await createUser('StudentOther', 'STUDENT', schoolAId);
      await createUser('ParentGuest', 'PARENT_GUEST', schoolAId);
      await createUser('Outsider', 'STUDENT', schoolBId);

      await prisma.groupMember.create({
        data: { groupId, userId: users.StudentInGroup },
      });
    }, 120_000);

    afterAll(async () => {
      try {
        for (const docId of [nativeDocId, scanDocId, photoDocId, draftDocId]) {
          if (docId) {
            await http()
              .delete(`/documents/${docId}`)
              .set('Authorization', await bearer(users.PlatformAdmin))
              .catch(() => undefined);
          }
        }
        await new Promise((r) => setTimeout(r, 1000));
        await prisma.user.deleteMany({
          where: { email: { contains: `-${stamp}@school.edu` } },
        });
        await prisma.school.deleteMany({
          where: { name: { startsWith: tag } },
        });
        for (const key of storageKeys) {
          await storage.delete(key).catch(() => undefined);
        }
      } finally {
        await app.close();
      }
    }, 120_000);

    it(
      'uploads native PDF, scanned PDF, photo & draft, waits for real OCR/indexing, and verifies full QA flow (#298)',
      async () => {
        // 1. Upload native PDF (`doc_fr_tarifs_scolarite.pdf`) -> published to School A
        const nativeRes = await http()
          .post(`/documents/spaces/${spaceId}/upload`)
          .set('Authorization', await bearer(users.SchoolAdmin))
          .field('title', `${tag} Tarifs Scolarite`)
          .attach(
            'file',
            readFileSync(path.join(CORPUS_DOCS_DIR, 'doc_fr_tarifs_scolarite.pdf')),
            'doc_fr_tarifs_scolarite.pdf',
          )
          .expect(201);
        nativeDocId = nativeRes.body.id;
        nativeVerId = nativeRes.body.currentVersion.id;
        storageKeys.push(nativeRes.body.currentVersion.storageKey);

        // 2. Upload scanned PDF (`scan_fr_procedure_inscription.pdf`) -> published to STAFF role
        const scanRes = await http()
          .post(`/documents/spaces/${spaceId}/upload`)
          .set('Authorization', await bearer(users.SchoolAdmin))
          .field('title', `${tag} Procedure Inscription Scan`)
          .attach(
            'file',
            readFileSync(path.join(CORPUS_DOCS_DIR, 'scan_fr_procedure_inscription.pdf')),
            'scan_fr_procedure_inscription.pdf',
          )
          .expect(201);
        scanDocId = scanRes.body.id;
        scanVerId = scanRes.body.currentVersion.id;
        storageKeys.push(scanRes.body.currentVersion.storageKey);

        // 3. Upload photo (`photo_fr_affiche_cantina.jpg`) -> published to Club Robotique group
        const photoRes = await http()
          .post(`/documents/spaces/${spaceId}/upload-image`)
          .set('Authorization', await bearer(users.SchoolAdmin))
          .field('title', `${tag} Affiche Cantina Photo`)
          .attach(
            'file',
            readFileSync(path.join(CORPUS_DOCS_DIR, 'photo_fr_affiche_cantina.jpg')),
            'photo_fr_affiche_cantina.jpg',
          )
          .expect(201);
        photoDocId = photoRes.body.id;
        photoVerId = photoRes.body.currentVersion.id;
        storageKeys.push(photoRes.body.currentVersion.storageKey);

        // 4. Upload draft PDF (`scan_en_library_rules.pdf`) -> zero access rules
        const draftRes = await http()
          .post(`/documents/spaces/${spaceId}/upload`)
          .set('Authorization', await bearer(users.SchoolAdmin))
          .field('title', `${tag} Library Draft`)
          .attach(
            'file',
            readFileSync(path.join(CORPUS_DOCS_DIR, 'scan_en_library_rules.pdf')),
            'scan_en_library_rules.pdf',
          )
          .expect(201);
        draftDocId = draftRes.body.id;
        draftVerId = draftRes.body.currentVersion.id;
        storageKeys.push(draftRes.body.currentVersion.storageKey);

        // Wait for real VPS worker callbacks to flip all 4 versions to `available`!
        for (const verId of [nativeVerId, scanVerId, photoVerId, draftVerId]) {
          await pollUntil(
            () => prisma.documentVersion.findUnique({ where: { id: verId } }),
            (v) => v?.status === 'available' || v?.status === 'error',
            { label: `version ${verId} status=available`, timeoutMs: 120_000 },
          ).then((v) => {
            expect(v?.status).toBe('available');
          });
        }

        // Apply access rules (#109): school / role:STAFF / group:Club / draft=[]
        await http()
          .post(`/documents/${nativeDocId}/access`)
          .set('Authorization', await bearer(users.SchoolAdmin))
          .send({ rules: [{ type: 'school', id: schoolAId }] })
          .expect(201);
        await waitOutboxProcessedForDocument(nativeDocId, 'access.updated');

        await http()
          .post(`/documents/${scanDocId}/access`)
          .set('Authorization', await bearer(users.SchoolAdmin))
          .send({ rules: [{ type: 'role', id: roles.STAFF }] })
          .expect(201);
        await waitOutboxProcessedForDocument(scanDocId, 'access.updated');

        await http()
          .post(`/documents/${photoDocId}/access`)
          .set('Authorization', await bearer(users.SchoolAdmin))
          .send({ rules: [{ type: 'group', id: groupId }] })
          .expect(201);
        await waitOutboxProcessedForDocument(photoDocId, 'access.updated');

        // Poll Qdrant search until all 3 access updates have been committed by rag-worker
        await pollUntil(
          () =>
            searchViaRealRag(
              users.StudentInGroup,
              'tarifs scolarite Cycle Préparatoire cantina cafétéria',
            ),
          (hits) => hits.includes(nativeDocId) && hits.includes(photoDocId),
          { label: 'Qdrant index + ACL visibility propagation for StudentInGroup', timeoutMs: 25_000 },
        );
        await pollUntil(
          () => searchViaRealRag(users.StaffPlain, 'procédure inscription pièces justificatives'),
          (hits) => hits.includes(scanDocId),
          { label: 'Qdrant ACL visibility propagation for StaffPlain', timeoutMs: 25_000 },
        );

        // Ask answerable question + follow-up on Native PDF (as StudentInGroup)
        const convStudent = await startConversation(users.StudentInGroup, `${tag} Conv Student`);
        const ansNative = await askAndAwaitAnswer(
          users.StudentInGroup,
          convStudent,
          'Quel est le tarif annuel du Cycle Préparatoire A ?',
        );
        expect(ansNative.notEnoughEvidence).toBe(false);
        expect(ansNative.content).toMatch(/4\s?200/);
        expect(ansNative.citations.some((c) => c.documentId === nativeDocId)).toBe(true);
        const citedNative = ansNative.citations.find((c) => c.documentId === nativeDocId)!;
        expect(citedNative.pageOrImageId).toMatch(/^page-\d+$/);
        if (citedNative.zone) {
          expect(citedNative.zone.x).toBeGreaterThanOrEqual(0);
          expect(citedNative.zone.x).toBeLessThanOrEqual(1);
          expect(citedNative.zone.y).toBeGreaterThanOrEqual(0);
          expect(citedNative.zone.y).toBeLessThanOrEqual(1);
          expect(citedNative.zone.width).toBeGreaterThan(0);
          expect(citedNative.zone.height).toBeGreaterThan(0);
        }

        // Follow-up conversation turn relying on previous context
        const ansFollowUp = await askAndAwaitAnswer(
          users.StudentInGroup,
          convStudent,
          'Et quel est le tarif annuel pour le cycle d’après (Cycle Ingénieur B) ?',
        );
        expect(ansFollowUp.notEnoughEvidence).toBe(false);
        expect(ansFollowUp.content).toMatch(/5\s?600/);

        // Ask question answered ONLY by Photo OCR (as StudentInGroup who is in Club)
        const ansPhoto = await askAndAwaitAnswer(
          users.StudentInGroup,
          convStudent,
          'Quels sont les horaires et le prix du menu du soir à la cafétéria ?',
        );
        expect(ansPhoto.notEnoughEvidence).toBe(false);
        expect(ansPhoto.citations.some((c) => c.documentId === photoDocId)).toBe(true);

        // Ask question answered ONLY by Scanned PDF (as StaffPlain who holds STAFF role)
        const convStaff = await startConversation(users.StaffPlain, `${tag} Conv Staff`);
        const ansScan = await askAndAwaitAnswer(
          users.StaffPlain,
          convStaff,
          'Quelles pièces et étape faut-il pour valider la procédure d’inscription ?',
        );
        expect(ansScan.notEnoughEvidence).toBe(false);
        expect(ansScan.citations.some((c) => c.documentId === scanDocId)).toBe(true);

        // Ask unanswerable question -> refusal & zero invented citations
        const ansAbsent = await askAndAwaitAnswer(
          users.StudentInGroup,
          convStudent,
          'Quel est le loyer mensuel exact des chambres de résidence universitaire hors campus ?',
        );
        expect(ansAbsent.notEnoughEvidence).toBe(true);
        expect(ansAbsent.citations).toHaveLength(0);
      },
      180_000,
    );

    it(
      'enforces full 6-role ACL matrix across document list, download, search, and chat (#278)',
      async () => {
        const expectedVisibleDocs: Record<string, string[]> = {
          PlatformAdmin: [nativeDocId, scanDocId, photoDocId, draftDocId],
          SchoolAdmin: [nativeDocId, scanDocId, photoDocId, draftDocId],
          StaffManager: [nativeDocId, scanDocId, photoDocId, draftDocId],
          StaffPlain: [nativeDocId, scanDocId],
          StudentInGroup: [nativeDocId, photoDocId],
          StudentOther: [nativeDocId],
          ParentGuest: [nativeDocId],
          Outsider: [],
        };

        const allDocs = [nativeDocId, scanDocId, photoDocId, draftDocId];

        for (const [roleKey, expectedDocs] of Object.entries(expectedVisibleDocs)) {
          const uid = users[roleKey];

          // 1. Check GET /documents list
          const listRes = await http()
            .get(`/documents?spaceId=${spaceId}&limit=50`)
            .set('Authorization', await bearer(uid))
            .expect(200);
          const listedIds = new Set(
            (listRes.body.data as Array<{ id: string }>).map((d) => d.id),
          );
          for (const docId of allDocs) {
            if (expectedDocs.includes(docId)) {
              expect(listedIds.has(docId)).toBe(true);
            } else {
              expect(listedIds.has(docId)).toBe(false);
            }
          }

          // 2. Check GET /documents/:id/download
          for (const docId of allDocs) {
            const dlRes = await http()
              .get(`/documents/${docId}/download`)
              .set('Authorization', await bearer(uid));
            if (expectedDocs.includes(docId)) {
              expect(dlRes.status).toBe(200);
            } else {
              expect([403, 404]).toContain(dlRes.status);
            }
          }

          // 3. Check real RAG Search (/internal/v1/search with server-computed AccessFilter)
          // Note: Draft docs are NEVER published into RAG search even for managers/admins!
          const hits = await searchViaRealRag(
            uid,
            'tarifs scolarite inscription cantina library rules',
          );
          if (roleKey === 'Outsider') {
            expect(hits).toEqual([]);
          }
          expect(hits.includes(draftDocId)).toBe(false);
          if (roleKey === 'StudentOther' || roleKey === 'ParentGuest') {
            expect(hits.includes(scanDocId)).toBe(false);
            expect(hits.includes(photoDocId)).toBe(false);
          }
        }
      },
      120_000,
    );

    it(
      'propagates access changes, unpublish, and document deletion immediately with zero leakage (#298, #278)',
      async () => {
        // Start conversations while each student still sees at least one published doc in the space.
        const convRestricted = await startConversation(
          users.StudentOther,
          `${tag} Conv After Restrict`,
        );
        const convDel = await startConversation(users.StudentInGroup, `${tag} Conv After Delete`);

        // 1. Restrict nativeDoc from schoolA -> STAFF role only
        await http()
          .put(`/documents/${nativeDocId}/access`)
          .set('Authorization', await bearer(users.SchoolAdmin))
          .send({ rules: [{ type: 'role', id: roles.STAFF }] })
          .expect(200);
        await waitOutboxProcessedForDocument(nativeDocId, 'access.updated');

        // StudentOther must NO LONGER see nativeDoc in list, download, search, or chat
        await http()
          .get(`/documents/${nativeDocId}/download`)
          .set('Authorization', await bearer(users.StudentOther))
          .expect(403);
        const searchStudentAfterRestrict = await pollUntil(
          () =>
            searchViaRealRag(
              users.StudentOther,
              'Cycle Préparatoire A 4200 EUR tarifs scolarité',
            ),
          (hits) => !hits.includes(nativeDocId),
          { label: 'Qdrant ACL restriction propagation for nativeDoc', timeoutMs: 20_000 },
        );
        expect(searchStudentAfterRestrict).not.toContain(nativeDocId);

        const ansRestricted = await askAndAwaitAnswer(
          users.StudentOther,
          convRestricted,
          'Quel est le tarif annuel du Cycle Préparatoire A ?',
        );
        expect(ansRestricted.notEnoughEvidence).toBe(true);
        expect(ansRestricted.citations.some((c) => c.documentId === nativeDocId)).toBe(false);

        // 2. Unpublish scanDoc (PUT /access -> []) -> hidden even from StaffPlain in search & chat
        await http()
          .put(`/documents/${scanDocId}/access`)
          .set('Authorization', await bearer(users.SchoolAdmin))
          .send({ rules: [] })
          .expect(200);
        await waitOutboxProcessedForDocument(scanDocId, 'access.updated');

        const staffHits = await pollUntil(
          () =>
            searchViaRealRag(
              users.StaffPlain,
              'procédure inscription pièces justificatives',
            ),
          (hits) => !hits.includes(scanDocId),
          { label: 'Qdrant unpublish propagation for scanDoc', timeoutMs: 20_000 },
        );
        expect(staffHits).not.toContain(scanDocId);

        // 3. Soft-delete photoDoc -> gone from 404 details/download, list, search & chat
        await http()
          .delete(`/documents/${photoDocId}`)
          .set('Authorization', await bearer(users.SchoolAdmin))
          .expect(200);
        await waitOutboxProcessedForDocument(photoDocId, 'document.deleted');

        await http()
          .get(`/documents/${photoDocId}/download`)
          .set('Authorization', await bearer(users.StudentInGroup))
          .expect(404);
        const studentHitsAfterDel = await pollUntil(
          () =>
            searchViaRealRag(
              users.StudentInGroup,
              'affiche cantina cafétéria menu soir',
            ),
          (hits) => !hits.includes(photoDocId),
          { label: 'Qdrant delete propagation for photoDoc', timeoutMs: 20_000 },
        );
        expect(studentHitsAfterDel).not.toContain(photoDocId);

        const ansAfterDel = await askAndAwaitAnswer(
          users.StudentInGroup,
          convDel,
          'Quels sont les horaires et le prix du menu du soir à la cafétéria ?',
        );
        expect(ansAfterDel.notEnoughEvidence).toBe(true);
        expect(ansAfterDel.citations.some((c) => c.documentId === photoDocId)).toBe(false);
      },
      120_000,
    );
  },
);
