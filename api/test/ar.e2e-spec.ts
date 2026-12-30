import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { Readable } from 'node:stream';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { AR_RECOGNIZER } from '../src/ar/constants/ar.constants.js';
import type { ArRecognizer } from '../src/ar/services/ar-recognition.service.js';
import { TokenService } from '../src/auth/services/token.service.js';
import { PrismaService } from '../src/database/prisma.service.js';
import { AntivirusService } from '../src/documents/services/antivirus.service.js';
import { SearchService } from '../src/search/services/search.service.js';
import type { SearchQueryDto } from '../src/search/dto/search-query.dto.js';
import { STORAGE_SERVICE } from '../src/storage/storage.constants.js';

/** Minimal PNG binary: valid magic bytes for image detection + readable stream through the storage fake. */
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('ar-test-image-bytes'),
]);

interface FakeStorage {
  files: Map<string, Buffer>;
  save: (key: string, data: Buffer | Uint8Array | string | Readable) => Promise<void>;
  read: (key: string) => Promise<Readable>;
  exists: (key: string) => Promise<boolean>;
  delete: (key: string) => Promise<void>;
  getMetadata: (key: string) => Promise<{ size: number; lastModified: Date }>;
}

function makeFakeStorage(): FakeStorage {
  const files = new Map<string, Buffer>();
  const toBuffer = async (data: Buffer | Uint8Array | string | Readable): Promise<Buffer> => {
    if (typeof data === 'string') return Buffer.from(data);
    if (Buffer.isBuffer(data)) return data;
    if (data instanceof Uint8Array) return Buffer.from(data);
    const chunks: Buffer[] = [];
    for await (const chunk of data) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
    return Buffer.concat(chunks);
  };
  return {
    files,
    save: async (key, data) => {
      files.set(key, await toBuffer(data));
    },
    read: async (key) => {
      const buffer = files.get(key);
      if (!buffer) throw new Error(`missing storage key ${key}`);
      return Readable.from(buffer);
    },
    exists: async (key) => files.has(key),
    delete: async (key) => {
      files.delete(key);
    },
    getMetadata: async (key) => {
      const buffer = files.get(key);
      if (!buffer) throw new Error(`missing storage key ${key}`);
      return { size: buffer.length, lastModified: new Date() };
    },
  };
}

const pngFile = { field: 'file', filename: 'frame.png', contentType: 'image/png', buffer: PNG };

describe('AR assistance (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let tokens: TokenService;
  let storage: FakeStorage;
  let searchMock: { search: ReturnType<typeof vi.fn> };
  let recognizerMock: { identify: ReturnType<typeof vi.fn> };

  const stamp = Date.now();
  const tag = `E2E-AR-${stamp}`;
  const roles: Record<string, string> = {};
  const userIds: string[] = [];
  let adminId = '';
  let schoolId = '';
  let otherSchoolId = '';
  let groupId = '';
  let spaceId = '';
  let space2Id = '';
  let otherSpaceId = '';
  let documentId = '';
  let document2Id = '';
  let otherDocumentId = '';
  let schoolAdminId = '';
  let contentManagerId = '';
  let staffId = '';
  let studentId = '';
  let otherSchoolAdminId = '';

  const fakeUserId = (id: string | null) => id ?? '00000000-0000-0000-0000-000000000000';
  const authTokens = new Map<string, string>();

  const as = (userId: string, method: 'get' | 'post' | 'patch' | 'delete', path: string, body?: object) => {
    const req = request(app.getHttpServer())
      [method](path)
      .set('Authorization', `Bearer ${authTokens.get(userId) ?? ''}`);
    return body === undefined ? req : req.send(body);
  };

  const createUser = async (name: string, roleName: string, school: string, group?: string) => {
    const user = await prisma.user.create({
      data: {
        email: `${tag}-${name}@school.edu`.toLowerCase(),
        fullName: `AR ${name}`,
        status: 'ACTIVE',
        assignments: {
          create: {
            schoolId: school,
            roleId: roles[roleName],
            groupId: group ?? null,
          },
        },
        ...(group ? { groupMemberships: { create: { groupId: group } } } : {}),
      },
      select: { id: true },
    });
    userIds.push(user.id);
    return user.id;
  };

  const makeDocument = async (space: string, school: string, title: string) => {
    const doc = await prisma.document.create({ data: { spaceId: space, title: `${tag} ${title}` } });
    const version = await prisma.documentVersion.create({
      data: {
        documentId: doc.id,
        storageKey: `${tag}/${doc.id}.pdf`,
        mimeType: 'application/pdf',
        checksum: doc.id,
        status: 'available',
      },
    });
    await prisma.document.update({ where: { id: doc.id }, data: { currentVersionId: version.id } });
    await prisma.documentAccess.create({
      data: { documentId: doc.id, schoolId: school, targetType: 'school', targetId: school },
    });
    return { documentId: doc.id, versionId: version.id };
  };

  const ficheBody = (overrides: Record<string, unknown> = {}) => ({
    spaceId,
    title: `${tag} Lab pump`,
    description: 'Water loop pump',
    status: 'draft',
    steps: [
      {
        title: 'Switch off the power',
        instruction: 'Press the red button.',
        warning: 'High voltage.',
        marker: { x: 0.5, y: 0.4, label: 'Power switch' },
        evidenceQuery: 'power switch steps',
        evidenceDocumentId: documentId,
        evidencePageOrImageId: 'page-4',
      },
      { title: 'Check the seal', instruction: 'Look for leaks.' },
    ],
    ...overrides,
  });

  const createFiche = async (overrides: Record<string, unknown> = {}, userId = contentManagerId) => {
    const res = await as(userId, 'post', '/ar/fiches', ficheBody(overrides));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body as {
      id: string;
      markerCode: string;
      markerUri: string;
      steps: Array<{ id: string; position: number; title: string; marker: unknown; warning: string | null }>;
    };
  };

  const publishFiche = async (id: string) => {
    const res = await as(contentManagerId, 'patch', `/ar/fiches/${id}`, { status: 'published' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body;
  };

  beforeAll(async () => {
    storage = makeFakeStorage();
    searchMock = { search: vi.fn() };
    recognizerMock = { identify: vi.fn() };

    const moduleFixture: TestingModule = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(STORAGE_SERVICE)
      .useValue(storage)
      .overrideProvider(SearchService)
      .useValue(searchMock)
      .overrideProvider(AR_RECOGNIZER)
      .useValue(recognizerMock as unknown as ArRecognizer)
      .overrideProvider(AntivirusService)
      .useValue({ scanBuffer: vi.fn().mockResolvedValue({ isInfected: false }) })
      .compile();
    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
    await app.init();
    prisma = app.get(PrismaService);
    tokens = app.get(TokenService);

    for (const role of await prisma.role.findMany()) roles[role.name] = role.id;
    const permUse = await prisma.permission.upsert({
      where: { code: 'ar:use' },
      update: {},
      create: { code: 'ar:use', description: 'AR use' },
    });
    const permManage = await prisma.permission.upsert({
      where: { code: 'ar:manage' },
      update: {},
      create: { code: 'ar:manage', description: 'AR manage' },
    });
    for (const roleName of ['PLATFORM_ADMIN', 'SCHOOL_ADMIN', 'CONTENT_MANAGER']) {
      if (!roles[roleName]) continue;
      for (const permission of [permUse, permManage]) {
        await prisma.rolePermission.upsert({
          where: { roleId_permissionId: { roleId: roles[roleName], permissionId: permission.id } },
          update: {},
          create: { roleId: roles[roleName], permissionId: permission.id },
        });
      }
    }
    for (const roleName of ['STAFF', 'STUDENT', 'PARENT_GUEST']) {
      if (!roles[roleName]) continue;
      await prisma.rolePermission.upsert({
        where: { roleId_permissionId: { roleId: roles[roleName], permissionId: permUse.id } },
        update: {},
        create: { roleId: roles[roleName], permissionId: permUse.id },
      });
    }
    if (roles.STAFF) {
      await prisma.rolePermission.deleteMany({
        where: { roleId: roles.STAFF, permissionId: permManage.id },
      });
    }

    const platformAdmin = await prisma.user.findFirst({
      where: { assignments: { some: { role: { name: 'PLATFORM_ADMIN' } } } },
      select: { id: true },
    });
    if (!platformAdmin) throw new Error('Seeded platform administrator not found');
    adminId = platformAdmin.id;

    schoolId = (await prisma.school.create({ data: { name: `${tag} School` } })).id;
    otherSchoolId = (await prisma.school.create({ data: { name: `${tag} Other school` } })).id;
    groupId = (await prisma.group.create({ data: { schoolId, name: `${tag} group`, type: 'class' } })).id;

    schoolAdminId = await createUser('schooladmin', 'SCHOOL_ADMIN', schoolId);
    contentManagerId = await createUser('content', 'CONTENT_MANAGER', schoolId);
    staffId = await createUser('staff', 'STAFF', schoolId);
    studentId = await createUser('student', 'STUDENT', schoolId, groupId);
    otherSchoolAdminId = await createUser('otheradmin', 'SCHOOL_ADMIN', otherSchoolId);

    spaceId = (await prisma.space.create({ data: { schoolId, name: `${tag} Space 1` } })).id;
    space2Id = (await prisma.space.create({ data: { schoolId, name: `${tag} Space 2` } })).id;
    otherSpaceId = (await prisma.space.create({ data: { schoolId: otherSchoolId, name: `${tag} Other space` } })).id;

    documentId = (await makeDocument(spaceId, schoolId, 'Pump manual')).documentId;
    document2Id = (await makeDocument(space2Id, schoolId, 'Valve manual')).documentId;
    otherDocumentId = (await makeDocument(otherSpaceId, otherSchoolId, 'Other manual')).documentId;

    for (const id of [adminId, schoolAdminId, contentManagerId, staffId, studentId, otherSchoolAdminId]) {
      authTokens.set(id, (await tokens.issueAccessToken(id)).accessToken);
    }
  });

  beforeEach(async () => {
    searchMock.search.mockReset();
    recognizerMock.identify.mockReset();
    storage.files.clear();
    await prisma.arFiche.deleteMany({ where: { spaceId: { in: [spaceId, space2Id, otherSpaceId] } } });
  });

  afterAll(async () => {
    await prisma.arFiche.deleteMany({
      where: { OR: [{ spaceId: { in: [spaceId, space2Id, otherSpaceId] } }, { createdById: { in: userIds } }] },
    });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.school.deleteMany({ where: { id: { in: [schoolId, otherSchoolId] } } });
    await app.close();
  });

  describe('permissions and school scoping', () => {
    it('rejects missing tokens and roles without ar permissions', async () => {
      await request(app.getHttpServer()).get('/ar/fiches').expect(401);
      await as(studentId, 'get', '/ar/fiches').expect(403);
      await as(studentId, 'post', '/ar/fiches', ficheBody()).expect(403);
      await as(staffId, 'post', '/ar/fiches', ficheBody()).expect(403);
      await as(staffId, 'get', '/ar/assist/interventions').expect(200);
      await as(studentId, 'get', '/ar/assist/fiches').expect(200);
      await as(studentId, 'post', '/ar/assist/interventions', { ficheId: fakeUserId(null) }).expect(404);
    });

    it('allows the content manager in the fiche school, and platform admins everywhere', async () => {
      const fiche = await createFiche(
        {
          spaceId: otherSpaceId,
          title: `${tag} other school fiche`,
          steps: [{ title: 'Other school step' }],
        },
        adminId,
      );
      const list = await as(contentManagerId, 'get', `/ar/fiches?schoolId=${schoolId}`).expect(200);
      expect(list.body.data.some((f: { id: string }) => f.id === fiche.id)).toBe(false);
      await as(adminId, 'get', `/ar/fiches/${fiche.id}`).expect(200);
      await as(contentManagerId, 'get', `/ar/fiches/${fiche.id}`).expect(403);
      await as(
        contentManagerId,
        'post',
        '/ar/fiches',
        ficheBody({ spaceId: otherSpaceId, steps: [{ title: 'Denied step' }] }),
      ).expect(403);
      await as(otherSchoolAdminId, 'get', `/ar/fiches?schoolId=${schoolId}`).expect(403);
      await as(schoolAdminId, 'get', `/ar/fiches?schoolId=${otherSchoolId}`).expect(403);
      await as(contentManagerId, 'post', '/ar/fiches', ficheBody({ spaceId: fakeUserId(null) })).expect(404);
    });
  });

  describe('fiche management (ar:manage)', () => {
    it('creates a fiche with ordered steps, marker and evidence reference', async () => {
      const res = await as(contentManagerId, 'post', '/ar/fiches', ficheBody()).expect(201);
      expect(res.body).toMatchObject({
        spaceId,
        spaceName: `${tag} Space 1`,
        schoolId,
        title: `${tag} Lab pump`,
        status: 'draft',
        stepCount: 2,
        referenceImageUrl: null,
      });
      expect(res.body.markerCode).toMatch(/^ar-[0-9a-f]{10}$/);
      expect(res.body.markerUri).toBe(`orvia://ar/${res.body.markerCode}`);
      expect(res.body.steps).toHaveLength(2);
      expect(res.body.steps[0]).toMatchObject({
        position: 0,
        title: 'Switch off the power',
        instruction: 'Press the red button.',
        warning: 'High voltage.',
        marker: { x: 0.5, y: 0.4, label: 'Power switch' },
        evidenceQuery: 'power switch steps',
        evidenceDocumentId: documentId,
        evidencePageOrImageId: 'page-4',
      });
      expect(res.body.steps[1]).toMatchObject({ position: 1, title: 'Check the seal', warning: null, marker: null });

      const detail = await as(contentManagerId, 'get', `/ar/fiches/${res.body.id}`).expect(200);
      expect(detail.body.steps.map((s: { title: string }) => s.title)).toEqual([
        'Switch off the power',
        'Check the seal',
      ]);

      const audit = await prisma.auditEvent.count({
        where: { category: 'ar', action: 'ar_fiche_created', entityId: res.body.id },
      });
      expect(audit).toBe(1);
    });

    it('validates the payload, evidence references and marker shape', async () => {
      await as(contentManagerId, 'post', '/ar/fiches', ficheBody({ title: '' })).expect(400);
      await as(contentManagerId, 'post', '/ar/fiches', ficheBody({ steps: [{ title: '' }] })).expect(400);
      await as(
        contentManagerId,
        'post',
        '/ar/fiches',
        ficheBody({ steps: [{ title: 'Bad marker', marker: {} }] }),
      ).expect(400);
      await as(
        contentManagerId,
        'post',
        '/ar/fiches',
        ficheBody({ steps: [{ title: 'Wrong space evidence', evidenceDocumentId: otherDocumentId }] }),
      ).expect(400);
      await as(
        contentManagerId,
        'post',
        '/ar/fiches',
        ficheBody({ steps: [{ title: 'Unknown query evidence', evidenceQuery: 'x' }] }),
      ).expect(400);
      await as(contentManagerId, 'post', '/ar/fiches', { ...ficheBody(), extra: true }).expect(400);
    });

    it('lists with filters and updates title, steps and publication', async () => {
      const first = await createFiche();
      await createFiche({
        title: `${tag} second fiche`,
        spaceId: space2Id,
        status: 'published',
        steps: [{ title: 'Space two step' }],
      });
      await publishFiche(first.id);

      const byQ = await as(contentManagerId, 'get', `/ar/fiches?q=${encodeURIComponent('second')}`).expect(200);
      expect(byQ.body.total).toBe(1);
      expect(byQ.body.data[0].title).toBe(`${tag} second fiche`);
      const bySpace = await as(contentManagerId, 'get', `/ar/fiches?spaceId=${spaceId}`).expect(200);
      expect(bySpace.body.data).toHaveLength(1);
      const published = await as(contentManagerId, 'get', '/ar/fiches?status=published').expect(200);
      expect(published.body.total).toBe(2);
      const page = await as(contentManagerId, 'get', '/ar/fiches?page=1&limit=1').expect(200);
      expect(page.body).toMatchObject({ total: 2, page: 1, limit: 1, totalPages: 2 });

      const patched = await as(contentManagerId, 'patch', `/ar/fiches/${first.id}`, {
        title: `${tag} patched pump`,
        steps: [{ title: 'Only step', instruction: 'Check oil level.' }],
      }).expect(200);
      expect(patched.body.title).toBe(`${tag} patched pump`);
      expect(patched.body.steps).toHaveLength(1);
      expect(patched.body.steps[0]).toMatchObject({ position: 0, title: 'Only step' });
      // steps were replaced: the old step ids are gone, the old confirmed references are not usable
      expect(patched.body.steps[0].id).not.toBe(first.steps[0].id);
      expect(patched.body.status).toBe('published');
    });

    it('soft-deletes a fiche: gone from admin and mobile lookups', async () => {
      const fiche = await createFiche({ status: 'published' });
      await as(contentManagerId, 'delete', `/ar/fiches/${fiche.id}`).expect(204);
      await as(contentManagerId, 'get', `/ar/fiches/${fiche.id}`).expect(404);
      await as(studentId, 'get', `/ar/assist/fiches/${fiche.id}`).expect(404);
      await as(studentId, 'get', `/ar/assist/fiches/by-marker/${fiche.markerCode}`).expect(404);
      expect((await as(studentId, 'get', '/ar/assist/fiches').expect(200)).body).toEqual([]);
    });

    it('uploads, streams and removes the reference image', async () => {
      const fiche = await createFiche({ status: 'published' });
      const uploaded = await as(contentManagerId, 'post', `/ar/fiches/${fiche.id}/reference-image`)
        .attach(pngFile.field, PNG, { filename: pngFile.filename, contentType: pngFile.contentType })
        .expect(201);
      expect(uploaded.body.referenceImageUrl).toBe(`/ar/fiches/${fiche.id}/reference-image`);
      expect([...storage.files.keys()].some((key) => key.startsWith(`ar/fiches/${fiche.id}/reference-`))).toBe(true);

      const managerImage = await as(contentManagerId, 'get', `/ar/fiches/${fiche.id}/reference-image`).expect(200);
      expect(managerImage.headers['content-type']).toContain('image/png');
      const assistImage = await as(studentId, 'get', `/ar/assist/fiches/${fiche.id}/reference-image`).expect(200);
      expect(assistImage.headers['content-type']).toContain('image/png');
      await as(studentId, 'get', `/ar/fiches/${fiche.id}/reference-image`).expect(403);

      const removed = await as(contentManagerId, 'delete', `/ar/fiches/${fiche.id}/reference-image`).expect(200);
      expect(removed.body.referenceImageUrl).toBeNull();
      expect([...storage.files.keys()].length).toBe(0);

      await as(contentManagerId, 'post', `/ar/fiches/${fiche.id}/reference-image`)
        .attach('file', Buffer.from('not an image'), { filename: 'bad.txt', contentType: 'text/plain' })
        .expect(400);
    });
  });

  describe('mobile AR side (ar:use)', () => {
    it('lists only published fiches of visible spaces and resolves markers', async () => {
      const draft = await createFiche({ title: `${tag} draft` });
      const published = await createFiche({ title: `${tag} published`, status: 'published' });
      const other = await createFiche(
        { spaceId: otherSpaceId, title: `${tag} other school`, status: 'published', steps: [{ title: 'Other' }] },
        adminId,
      );

      const list = await as(studentId, 'get', '/ar/assist/fiches').expect(200);
      expect(list.body.map((f: { id: string }) => f.id)).toEqual([published.id]);
      expect(list.body[0].steps).toHaveLength(2);
      const inSpace = await as(studentId, 'get', `/ar/assist/fiches?spaceId=${space2Id}`).expect(200);
      expect(inSpace.body).toEqual([]);
      await as(studentId, 'get', `/ar/assist/fiches/${draft.id}`).expect(404);
      await as(studentId, 'get', `/ar/assist/fiches/${other.id}`).expect(404);

      expect((await as(studentId, 'get', `/ar/assist/fiches/by-marker/${published.markerCode}`).expect(200)).body.id).toBe(
        published.id,
      );
      expect(
        (await as(studentId, 'get', `/ar/assist/fiches/by-marker/${encodeURIComponent(published.markerUri)}`).expect(200))
          .body.id,
      ).toBe(published.id);
      expect(
        (await as(studentId, 'get', `/ar/assist/fiches/by-marker/${published.markerCode.toUpperCase()}`).expect(200))
          .body.id,
      ).toBe(published.id);
      await as(studentId, 'get', '/ar/assist/fiches/by-marker/!!').expect(400);
      await as(studentId, 'get', `/ar/assist/fiches/by-marker/${draft.markerCode}`).expect(404);
      await as(studentId, 'get', `/ar/assist/fiches/by-marker/${other.markerCode}`).expect(404);
    });

    it('returns RAG evidence for a step and for a free request, with the step preferences first', async () => {
      const fiche = await createFiche({ status: 'published' });
      const versionId = (await prisma.documentVersion.findFirstOrThrow({ where: { documentId } })).id;
      const otherVersionId = (await prisma.documentVersion.findFirstOrThrow({ where: { documentId: document2Id } })).id;
      const passage = (document: string, version: string, page: string, title: string) => ({
        versionId: version,
        pageNumber: page === 'page-4' ? 4 : 9,
        pageOrImageId: page,
        sectionTitle: null,
        excerpt: `Passage from ${title}`,
        zone: null,
      });
      searchMock.search.mockResolvedValue({
        data: [
          {
            documentId: document2Id,
            title: `${tag} Valve manual`,
            spaceId: space2Id,
            spaceName: `${tag} Space 2`,
            schoolName: `${tag} School`,
            versionId: otherVersionId,
            mimeType: 'application/pdf',
            createdAt: new Date(),
            passageCount: 1,
            passages: [passage(document2Id, otherVersionId, 'page-9', 'valve')],
          },
          {
            documentId,
            title: `${tag} Pump manual`,
            spaceId,
            spaceName: `${tag} Space 1`,
            schoolName: `${tag} School`,
            versionId,
            mimeType: 'application/pdf',
            createdAt: new Date(),
            passageCount: 2,
            passages: [
              passage(documentId, versionId, 'page-8', 'pump p8'),
              passage(documentId, versionId, 'page-4', 'power switch'),
            ],
          },
        ],
        total: 2,
        page: 1,
        limit: 10,
        totalPages: 1,
      });

      const evidence = await as(
        studentId,
        'post',
        `/ar/assist/fiches/${fiche.id}/steps/${fiche.steps[0].id}/evidence`,
      ).expect(200);
      expect(evidence.body).toMatchObject({ query: 'power switch steps', found: true });
      expect(evidence.body.passages).toHaveLength(3);
      // preferred document, version and page of the step come first
      expect(evidence.body.passages[0]).toMatchObject({
        documentId,
        pageNumber: 4,
        pageOrImageId: 'page-4',
        versionId,
        mimeType: 'application/pdf',
      });
      expect(evidence.body.passages[0].versionNumber).toBe(1);
      const [actor, query] = searchMock.search.mock.calls[0] as [unknown, SearchQueryDto];
      expect(actor).toMatchObject({ id: studentId });
      expect(query).toMatchObject({ q: 'power switch steps', spaceId });

      const free = await as(studentId, 'post', `/ar/assist/fiches/${fiche.id}/search`, { q: 'pump pressure' }).expect(200);
      expect(free.body.query).toBe('pump pressure');
      expect(free.body.found).toBe(true);
      await as(studentId, 'post', `/ar/assist/fiches/${fiche.id}/steps/${fakeUserId(null)}/evidence`).expect(404);
      await as(studentId, 'post', `/ar/assist/fiches/${fiche.id}/search`, { q: 'x' }).expect(400);
    });

    it('recognises a frame against the published visible fiches only', async () => {
      const draft = await createFiche({ title: `${tag} draft` });
      const published = await createFiche({ title: `${tag} published`, status: 'published' });
      await createFiche(
        { spaceId: otherSpaceId, title: `${tag} other school`, status: 'published', steps: [{ title: 'Other' }] },
        adminId,
      );

      recognizerMock.identify.mockResolvedValue({ ficheId: published.id, reason: null });
      const matched = await as(studentId, 'post', '/ar/assist/recognize')
        .attach(pngFile.field, PNG, { filename: pngFile.filename, contentType: pngFile.contentType })
        .expect(200);
      expect(matched.body).toMatchObject({
        matched: true,
        reason: null,
        ficheId: published.id,
        ficheTitle: `${tag} published`,
        spaceId,
      });
      const candidates = recognizerMock.identify.mock.calls[0][0].candidates as Array<{ id: string }>;
      expect(candidates.map((c) => c.id)).toEqual([published.id]);
      expect(candidates.some((c) => c.id === draft.id)).toBe(false);

      recognizerMock.identify.mockResolvedValue({ ficheId: null, reason: 'no_match' });
      const missed = await as(studentId, 'post', '/ar/assist/recognize')
        .attach(pngFile.field, PNG, { filename: pngFile.filename, contentType: pngFile.contentType })
        .expect(200);
      expect(missed.body).toMatchObject({ matched: false, reason: 'no_match', ficheId: null });

      await as(studentId, 'post', '/ar/assist/recognize')
        .attach('file', Buffer.from('bad'), { filename: 'bad.png', contentType: 'image/png' })
        .expect(400);
    });
  });

  describe('interventions and annotated photos', () => {
    it('runs the full field intervention lifecycle, scoped to its owner and school', async () => {
      const fiche = await createFiche({ status: 'published' });
      const [step1, step2] = fiche.steps;

      const created = await as(studentId, 'post', '/ar/assist/interventions', {
        ficheId: fiche.id,
        deviceId: 'device-ar-1',
      }).expect(201);
      expect(created.body).toMatchObject({
        ficheId: fiche.id,
        ficheTitle: `${tag} Lab pump`,
        status: 'in_progress',
        userId: studentId,
        deviceId: 'device-ar-1',
        confirmedSteps: [],
        photoUrl: null,
        completedAt: null,
      });
      const id = created.body.id as string;

      const confirmed = await as(studentId, 'patch', `/ar/assist/interventions/${id}`, {
        confirmedStepIds: [step1.id, step2.id, step1.id],
        note: 'Replaced the seal.',
      }).expect(200);
      expect(confirmed.body.confirmedSteps).toHaveLength(2);
      expect(confirmed.body.confirmedSteps[0]).toMatchObject({
        stepId: step1.id,
        title: 'Switch off the power',
        position: 0,
      });
      expect(confirmed.body.confirmedSteps[1]).toMatchObject({ stepId: step2.id, title: 'Check the seal', position: 1 });
      const firstConfirmedAt = confirmed.body.confirmedSteps[0].confirmedAt as string;

      const completed = await as(studentId, 'patch', `/ar/assist/interventions/${id}`, {
        confirmedStepIds: [step1.id],
        status: 'completed',
      }).expect(200);
      expect(completed.body.status).toBe('completed');
      expect(completed.body.completedAt).not.toBeNull();
      expect(completed.body.confirmedSteps).toHaveLength(1);
      expect(completed.body.confirmedSteps[0].confirmedAt).toBe(firstConfirmedAt);
      expect(completed.body.note).toBe('Replaced the seal.');

      await as(studentId, 'patch', `/ar/assist/interventions/${id}`, {
        confirmedStepIds: [fakeUserId(null)],
      }).expect(400);

      const photo = await as(studentId, 'post', `/ar/assist/interventions/${id}/photo`)
        .attach(pngFile.field, PNG, { filename: pngFile.filename, contentType: pngFile.contentType })
        .field('annotations', JSON.stringify([{ x: 1.2, y: -0.3, label: 'Power switch' }, { x: 0.4, y: 0.6, label: 'Seal' }]))
        .expect(201);
      expect(photo.body.photoUrl).toBe(`/ar/interventions/${id}/photo`);
      expect(photo.body.photoAnnotations).toEqual([
        { x: 1, y: 0, label: 'Power switch' },
        { x: 0.4, y: 0.6, label: 'Seal' },
      ]);
      await as(studentId, 'post', `/ar/assist/interventions/${id}/photo`)
        .attach(pngFile.field, PNG, { filename: pngFile.filename, contentType: pngFile.contentType })
        .field('annotations', 'not-json')
        .expect(400);

      const ownPhoto = await as(studentId, 'get', `/ar/interventions/${id}/photo`).expect(200);
      expect(ownPhoto.headers['content-type']).toContain('image/png');

      const ownList = await as(studentId, 'get', '/ar/assist/interventions').expect(200);
      expect(ownList.body.total).toBe(1);
      expect(ownList.body.data[0].id).toBe(id);
      await as(studentId, 'get', `/ar/assist/interventions/${id}`).expect(200);

      // another mobile user cannot see or change it
      const staffList = await as(staffId, 'get', '/ar/assist/interventions').expect(200);
      expect(staffList.body.total).toBe(0);
      await as(staffId, 'get', `/ar/assist/interventions/${id}`).expect(404);
      await as(staffId, 'patch', `/ar/assist/interventions/${id}`, { note: 'x' }).expect(404);
      await as(staffId, 'post', `/ar/assist/interventions/${id}/photo`)
        .attach(pngFile.field, PNG, { filename: pngFile.filename, contentType: pngFile.contentType })
        .expect(404);
      await as(staffId, 'get', `/ar/interventions/${id}/photo`).expect(403);

      // portal management: school-scoped managers see it and its photo, other schools do not
      const adminList = await as(contentManagerId, 'get', '/ar/interventions').expect(200);
      expect(adminList.body.total).toBe(1);
      expect(adminList.body.data[0]).toMatchObject({
        id,
        ficheId: fiche.id,
        schoolId,
        userEmail: `${tag}-student@school.edu`.toLowerCase(),
        userFullName: 'AR student',
        status: 'completed',
        note: 'Replaced the seal.',
        photoUrl: `/ar/interventions/${id}/photo`,
      });
      const filtered = await as(contentManagerId, 'get', `/ar/interventions?status=completed&userId=${studentId}`).expect(200);
      expect(filtered.body.total).toBe(1);
      const byFiche = await as(contentManagerId, 'get', `/ar/interventions?ficheId=${fiche.id}`).expect(200);
      expect(byFiche.body.total).toBe(1);
      const today = new Date().toISOString().slice(0, 10);
      const byDate = await as(contentManagerId, 'get', `/ar/interventions?from=${today}&to=${today}`).expect(200);
      expect(byDate.body.total).toBe(1);
      await as(contentManagerId, 'get', '/ar/interventions?from=2026-12-31&to=2026-01-01').expect(400);
      await as(contentManagerId, 'get', `/ar/interventions/${id}`).expect(200);
      await as(contentManagerId, 'get', `/ar/interventions/${id}/photo`).expect(200);
      await as(contentManagerId, 'get', `/ar/interventions?schoolId=${otherSchoolId}`).expect(403);

      // other school admin cannot see it
      const otherList = await as(otherSchoolAdminId, 'get', '/ar/interventions').expect(200);
      expect(otherList.body.total).toBe(0);
      await as(otherSchoolAdminId, 'get', `/ar/interventions/${id}`).expect(403);
      await as(otherSchoolAdminId, 'get', `/ar/interventions/${id}/photo`).expect(403);

      const audit = await prisma.auditEvent.count({
        where: { category: 'ar', action: 'ar_intervention_recorded', entityId: id },
      });
      expect(audit).toBeGreaterThanOrEqual(3);
    });

    it('refuses interventions on draft or out-of-scope fiches', async () => {
      const draft = await createFiche();
      await as(studentId, 'post', '/ar/assist/interventions', { ficheId: draft.id }).expect(404);
      const other = await createFiche(
        { spaceId: otherSpaceId, status: 'published', steps: [{ title: 'Other' }] },
        adminId,
      );
      await as(studentId, 'post', '/ar/assist/interventions', { ficheId: other.id }).expect(404);
      await as(studentId, 'get', `/ar/assist/interventions/${fakeUserId(null)}`).expect(404);
    });
  });
});
