import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { TokenService } from '../src/auth/services/token.service.js';
import { PrismaService } from '../src/database/prisma.service.js';
import { MockRagService, RAG_SERVICE, type RagSearchHit, type RagService } from '../src/rag-client/index.js';

/**
 * Corpus search (#281): grouping, filters, pagination, and the second check of what the index returns. Who finds
 * which document is in `access-control-matrix.e2e-spec.ts`.
 */
describe('GET /search (e2e) (#281)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let tokens: TokenService;
  let rag: RagService;

  const stamp = Date.now();
  const tag = `E2E281${stamp}`;
  let schoolId = '';
  let studentId = '';
  const spaces = { fr: '', en: '' };
  const docs: Record<'handbook' | 'sheet' | 'old' | 'staffOnly', { id: string; versionId: string }> = {} as never;

  const search = async (query: Record<string, string | number>, userId = studentId) =>
    request(app.getHttpServer())
      .get('/search')
      .query(query)
      .set('Authorization', `Bearer ${(await tokens.issueAccessToken(userId)).accessToken}`);
  const ids = (res: { body: { data: { documentId: string }[] } }) => res.body.data.map((d) => d.documentId);

  const hit = (doc: { id: string; versionId: string }, over: Partial<RagSearchHit> = {}): RagSearchHit => ({
    chunkId: randomUUID(),
    documentId: doc.id,
    versionId: doc.versionId,
    documentName: 'any',
    versionNumber: 1,
    schoolId,
    spaceId: spaces.en,
    language: 'en',
    pageNumber: 7,
    pageOrImageId: 'page-7',
    sectionTitle: 'Lost cards',
    zone: { x: 0.1, y: 0.2, width: 0.5, height: 0.1 },
    excerpt: 'A lost card is renewed at the front desk.',
    score: 0.9,
    ...over,
  });
  const indexReturns = (...hits: RagSearchHit[]) =>
    vi.spyOn(rag, 'search').mockResolvedValue({
      contractVersion: '1.0',
      requestId: 'req',
      hits,
      totalHits: hits.length,
      latencyMs: 1,
      createdAt: new Date().toISOString(),
    });

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
    await app.init();
    prisma = app.get(PrismaService);
    tokens = app.get(TokenService);
    rag = app.get<RagService>(RAG_SERVICE);

    const role = await prisma.role.findUniqueOrThrow({ where: { name: 'STUDENT' } });
    schoolId = (await prisma.school.create({ data: { name: `${tag} School` } })).id;
    studentId = (
      await prisma.user.create({ data: { email: `${tag}@school.edu`.toLowerCase(), fullName: 'Student', status: 'ACTIVE' } })
    ).id;
    await prisma.userAssignment.create({ data: { userId: studentId, schoolId, roleId: role.id } });
    for (const language of ['fr', 'en'] as const) {
      spaces[language] = (await prisma.space.create({ data: { schoolId, name: `${tag} ${language}`, language } })).id;
    }

    const add = async (name: keyof typeof docs, spaceId: string, mimeType: string, createdAt: string, shared = true) => {
      const doc = await prisma.document.create({
        data: { spaceId, title: `${tag} ${name}`, tags: 'campus', createdAt: new Date(createdAt) },
      });
      const version = await prisma.documentVersion.create({
        data: { documentId: doc.id, storageKey: `${tag}/${name}`, mimeType, checksum: `${tag}-${name}`, status: 'available' },
      });
      await prisma.document.update({ where: { id: doc.id }, data: { currentVersionId: version.id } });
      if (shared) {
        await prisma.documentAccess.create({ data: { documentId: doc.id, targetType: 'school', targetId: schoolId, schoolId } });
      }
      docs[name] = { id: doc.id, versionId: version.id };
    };
    await add('handbook', spaces.en, 'application/pdf', '2026-10-05T23:30:00Z');
    await add('sheet', spaces.fr, 'text/csv', '2026-10-06T08:00:00Z');
    await add('old', spaces.fr, 'application/pdf', '2025-01-10T08:00:00Z');
    await add('staffOnly', spaces.fr, 'application/pdf', '2026-10-06T08:00:00Z', false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    (rag as MockRagService).setNextFault(null);
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: studentId } });
    await prisma.school.deleteMany({ where: { id: schoolId } });
    await app.close();
  });

  it('groups the passages by document, best first, with what is needed to open the page', async () => {
    indexReturns(
      hit(docs.old, { pageNumber: 2, pageOrImageId: 'page-2', zone: null, sectionTitle: null }),
      hit(docs.handbook),
      hit(docs.old, { pageNumber: 9, pageOrImageId: 'page-9' }),
    );
    const res = await search({ q: 'renew my card' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ total: 2, page: 1, limit: 10, totalPages: 1 });
    expect(ids(res)).toEqual([docs.old.id, docs.handbook.id]);
    expect(res.body.data[0]).toMatchObject({ passageCount: 2, title: `${tag} old`, spaceName: `${tag} fr`, schoolName: `${tag} School` });
    expect(res.body.data[0].passages.map((p: { pageNumber: number }) => p.pageNumber)).toEqual([2, 9]);
    expect(res.body.data[0].passages[0]).toMatchObject({ zone: null, sectionTitle: null });
    expect(res.body.data[1]).toMatchObject({
      versionId: docs.handbook.versionId,
      mimeType: 'application/pdf',
      passages: [
        {
          versionId: docs.handbook.versionId,
          pageNumber: 7,
          pageOrImageId: 'page-7',
          sectionTitle: 'Lost cards',
          excerpt: 'A lost card is renewed at the front desk.',
          zone: { x: 0.1, y: 0.2, width: 0.5, height: 0.1 },
        },
      ],
    });
  });

  it('keeps the five best passages of a document and counts the others', async () => {
    indexReturns(...Array.from({ length: 8 }, () => hit(docs.handbook)));
    const [doc] = (await search({ q: 'renew my card' })).body.data;
    expect(doc.passageCount).toBe(8);
    expect(doc.passages).toHaveLength(5);
  });

  it('sends only readable documents to the search, and drops what the index should no longer return', async () => {
    const spy = indexReturns(
      hit(docs.staffOnly, { excerpt: 'SECRET' }),
      hit(docs.handbook, { versionId: randomUUID(), excerpt: 'STALE' }),
      hit({ id: randomUUID(), versionId: randomUUID() }, { excerpt: 'UNKNOWN' }),
    );
    const res = await search({ q: 'renew my card' });
    expect(res.body).toEqual({ data: [], total: 0, page: 1, limit: 10, totalPages: 0 });
    const sent = spy.mock.calls[0][0];
    expect([...sent.documentIds!].sort()).toEqual([docs.handbook.id, docs.sheet.id, docs.old.id].sort());
    expect(sent.accessFilter).toMatchObject({ userId: studentId, schoolIds: [schoolId], roleNames: ['STUDENT'], allowAllSchools: false });
    expect(sent.accessFilter.managedSchoolIds).toBeUndefined();
  });

  it('finds a document by its title or tags even when no passage matches', async () => {
    indexReturns();
    const res = await search({ q: `campus ${tag.toLowerCase()} hand` });
    expect(ids(res)).toEqual([docs.handbook.id]);
    expect(res.body.data[0]).toMatchObject({ passageCount: 0, passages: [], versionId: docs.handbook.versionId });
  });

  it.each([
    ['space', () => ({ spaceId: spaces.en }), ['handbook']],
    ['type', () => ({ type: 'spreadsheet' }), ['sheet']],
    ['language', () => ({ language: 'fr' }), ['old', 'sheet']],
    ['first day', () => ({ from: '2026-10-06' }), ['sheet']],
    ['last day, included', () => ({ to: '2026-10-05' }), ['handbook', 'old']],
    ['several', () => ({ type: 'pdf', from: '2026-01-01', to: '2026-12-31' }), ['handbook']],
    ['nothing left', () => ({ spaceId: randomUUID() }), []],
  ] as const)('filters by %s', async (_name, filter, expected) => {
    const res = await search({ q: tag, ...filter() });
    expect(res.status).toBe(200);
    expect(ids(res).sort()).toEqual(expected.map((name) => docs[name].id).sort());
  });

  it('pages through the documents without repeating one', async () => {
    const pages = await Promise.all([1, 2, 3].map((page) => search({ q: tag, page, limit: 2 })));
    expect(pages.map((p) => p.body.data.length)).toEqual([2, 1, 0]);
    expect(pages[0].body).toMatchObject({ total: 3, totalPages: 2 });
    expect(new Set(pages.flatMap(ids)).size).toBe(3);
  });

  it.each([
    [{}],
    [{ q: ' a ' }],
    [{ q: 'x'.repeat(201) }],
    [{ q: 'card', type: 'video' }],
    [{ q: 'card', language: 'de' }],
    [{ q: 'card', from: '2026-02-30' }],
    [{ q: 'card', from: '2026-10-06T10:00:00Z' }],
    [{ q: 'card', from: '2026-10-06', to: '2026-10-05' }],
    [{ q: 'card', limit: 51 }],
    [{ q: 'card', accessFilter: 'all' }],
  ])('answers 400 to %j', async (query) => {
    expect((await search(query as Record<string, string>)).status).toBe(400);
  });

  it('answers 401 without a token, and 503 when the search service is down', async () => {
    expect((await request(app.getHttpServer()).get('/search?q=card')).status).toBe(401);
    (rag as MockRagService).setNextFault({ errorCode: 'RAG_STORE_UNAVAILABLE' });
    const res = await search({ q: 'card' });
    expect(res.status).toBe(503);
    expect(res.body.errorCode).toBe('RAG_STORE_UNAVAILABLE');
  });

  it('does not call the search service for someone who can read nothing', async () => {
    const spy = vi.spyOn(rag, 'search');
    const role = await prisma.role.findUniqueOrThrow({ where: { name: 'PARENT_GUEST' } });
    const guest = await prisma.user.create({ data: { email: `${tag}-g@school.edu`.toLowerCase(), fullName: 'G', status: 'ACTIVE' } });
    await prisma.userAssignment.create({ data: { userId: guest.id, schoolId, roleId: role.id } });
    const res = await search({ q: tag }, guest.id);
    await prisma.user.delete({ where: { id: guest.id } });
    expect(res.body).toMatchObject({ data: [], total: 0 });
    expect(spy).not.toHaveBeenCalled();
  });
});
