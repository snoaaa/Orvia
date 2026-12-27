import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { TokenService } from '../src/auth/services/token.service.js';
import { PrismaService } from '../src/database/prisma.service.js';
import { RAG_SERVICE, type RagAnswerResponse, type RagService } from '../src/rag-client/index.js';
import { STORAGE_SERVICE } from '../src/storage/storage.constants.js';
import type { StorageService } from '../src/storage/storage.service.js';

/**
 * Access-control matrix (#278, §4.7, §9): every kind of user against every state of a document, on each path
 * that can show it: document list, details, download, preview, space list, search (#281) and chat. Each document has its own
 * space, so a chat answer can only come from that document.
 *
 * Runs with the mock RAG provider, whose retrieval applies the access filter the API builds to the real rules in
 * the database. `rag-full-flow.e2e-spec.ts` runs the same matrix against the real RAG and the sample corpus.
 */
const ACTORS = ['PlatformAdmin', 'SchoolAdmin', 'StaffWithRights', 'Staff', 'Student', 'Guest', 'OtherSchoolStudent'] as const;
type Actor = (typeof ACTORS)[number];

const DOCS = ['School', 'Group', 'Role', 'Person', 'Draft', 'Unpublished', 'Deleted'] as const;
type Doc = (typeof DOCS)[number];

const LIVE: Doc[] = ['School', 'Group', 'Role', 'Person', 'Draft', 'Unpublished'];

/** The documents each user may open. Anything else must be invisible on every path. */
const MAY_OPEN: Record<Actor, Doc[]> = {
  PlatformAdmin: LIVE,
  SchoolAdmin: LIVE,
  StaffWithRights: LIVE,
  Staff: ['School', 'Role'],
  Student: ['School', 'Group'],
  Guest: ['Person'],
  OtherSchoolStudent: [],
};
const READERS: Actor[] = ['Staff', 'Student', 'Guest', 'OtherSchoolStudent'];

describe('Access-control matrix (e2e) (#278)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let tokens: TokenService;
  let storage: StorageService;
  let rag: RagService;

  const stamp = Date.now();
  const tag = `E2E-278-${stamp}`;
  const users = {} as Record<Actor, string>;
  const docs = {} as Record<Doc, string>;
  const versions = {} as Record<Doc, string>;
  const spaces = {} as Record<Doc, string>;
  const roles: Record<string, string> = {};
  const storageKeys: string[] = [];
  let schoolId = '';
  let groupId = '';

  const http = () => request(app.getHttpServer());
  const bearer = async (actor: Actor) => `Bearer ${(await tokens.issueAccessToken(users[actor])).accessToken}`;
  const get = async (actor: Actor, path: string) => http().get(path).set('Authorization', await bearer(actor));
  /** Asserts the HTTP status (with the body in the failure message) and returns the response. */
  const check = <T extends { status: number; body: unknown }>(res: T, status: number): T => {
    expect({ status: res.status, body: res.body }).toMatchObject({ status });
    return res;
  };
  const docNames = (ids: string[]) => DOCS.filter((doc) => ids.includes(docs[doc]));

  const listed = async (actor: Actor) =>
    docNames(
      check(await get(actor, `/documents?q=${tag}&limit=100`), 200).body.data.map((d: { id: string }) => d.id),
    );
  /** Documents found by the search (#281), and those it shows a passage of. */
  const searched = async (actor: Actor) => {
    const { data } = check(await get(actor, `/search?q=${tag}&limit=50`), 200).body as {
      data: { documentId: string; passages: unknown[] }[];
    };
    return {
      found: docNames(data.map((d) => d.documentId)),
      quoted: docNames(data.filter((d) => d.passages.length > 0).map((d) => d.documentId)),
    };
  };
  const listedSpaces = async (actor: Actor) => {
    const res = check(await get(actor, `/documents/spaces?search=${tag}&limit=100`), 200);
    const ids = res.body.data.map((s: { id: string }) => s.id);
    return DOCS.filter((doc) => ids.includes(spaces[doc]));
  };
  /** Documents whose `route` answers 200; every other one must be refused with 403 or 404. */
  const opened = async (actor: Actor, route: '' | '/download' | '/stream') => {
    const open: Doc[] = [];
    for (const doc of DOCS) {
      const res = await get(actor, `/documents/${docs[doc]}${route}`);
      if (res.status === 200) open.push(doc);
      else expect([403, 404], `${actor} on ${doc}${route}`).toContain(res.status);
    }
    return open;
  };

  /** Asks a question in the space of `doc` and waits for the answer, as the chat of the apps does. */
  const ask = async (actor: Actor, doc: Doc) => {
    const conversation = await prisma.conversation.create({
      data: { userId: users[actor], spaceId: spaces[doc], title: `${tag} ${doc}` },
    });
    const authorization = await bearer(actor);
    const path = `/conversations/${conversation.id}/messages`;
    const asked = check(
      await http().post(path).set('Authorization', authorization).send({ question: 'What does the document say?', spaceIds: [spaces[doc]] }),
      201,
    );
    const deadline = Date.now() + 10_000;
    for (;;) {
      const res = check(await http().get(`${path}/${asked.body.id}/status`).set('Authorization', authorization), 200);
      if (res.body.status === 'done') return { messageId: asked.body.id as string, path, answer: res.body.answer };
      if (res.body.status === 'failed' || Date.now() > deadline) throw new Error(`No answer: ${JSON.stringify(res.body)}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };
  const cited = (answer: { citations: { documentId: string }[] }) => docNames(answer.citations.map((c) => c.documentId));

  const setRules = async (doc: Doc, rules: { type: string; id: string }[]) =>
    check(
      await http().put(`/documents/${docs[doc]}/access`).set('Authorization', await bearer('SchoolAdmin')).send({ rules }),
      200,
    );

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
    await app.init();
    prisma = app.get(PrismaService);
    tokens = app.get(TokenService);
    storage = app.get(STORAGE_SERVICE);
    rag = app.get<RagService>(RAG_SERVICE);

    for (const role of await prisma.role.findMany()) roles[role.name] = role.id;
    schoolId = (await prisma.school.create({ data: { name: `${tag} School` } })).id;
    const otherSchoolId = (await prisma.school.create({ data: { name: `${tag} Other school` } })).id;
    groupId = (await prisma.group.create({ data: { schoolId, name: `${tag} Club`, type: 'group' } })).id;

    const user = async (actor: Actor, role: string, school = schoolId) => {
      const created = await prisma.user.create({
        data: { email: `${tag}-${actor}@school.edu`.toLowerCase(), fullName: actor, status: 'ACTIVE' },
      });
      await prisma.userAssignment.create({ data: { userId: created.id, schoolId: school, roleId: roles[role] } });
      users[actor] = created.id;
    };
    await user('SchoolAdmin', 'SCHOOL_ADMIN');
    await user('StaffWithRights', 'CONTENT_MANAGER');
    await user('Staff', 'STAFF');
    await user('Student', 'STUDENT');
    await user('Guest', 'PARENT_GUEST');
    await user('OtherSchoolStudent', 'STUDENT', otherSchoolId);
    users.PlatformAdmin = (
      await prisma.user.findUniqueOrThrow({ where: { email: process.env.PLATFORM_ADMIN_EMAIL || 'admin@wamdp.platform' } })
    ).id;
    await prisma.groupMember.create({ data: { groupId, userId: users.Student } });

    for (const name of DOCS) {
      spaces[name] = (await prisma.space.create({ data: { schoolId, name: `${tag} ${name}`, language: 'en' } })).id;
      docs[name] = (await prisma.document.create({ data: { spaceId: spaces[name], title: `${tag} ${name}` } })).id;
      const storageKey = `e2e-278/${stamp}/${name}.txt`;
      await storage.save(storageKey, `content of ${name}`);
      storageKeys.push(storageKey);
      versions[name] = (
        await prisma.documentVersion.create({
          data: { documentId: docs[name], storageKey, mimeType: 'text/plain', checksum: `${tag}-${name}`, status: 'available' },
        })
      ).id;
      await prisma.document.update({ where: { id: docs[name] }, data: { currentVersionId: versions[name] } });
    }

    const wholeSchool = [{ type: 'school', id: schoolId }];
    await setRules('School', wholeSchool);
    await setRules('Group', [{ type: 'group', id: groupId }]);
    await setRules('Role', [{ type: 'role', id: roles.STAFF }]);
    await setRules('Person', [{ type: 'user', id: users.Guest }]);
    // Published, then withdrawn or deleted once indexed.
    await setRules('Unpublished', wholeSchool);
    await setRules('Unpublished', []);
    await setRules('Deleted', wholeSchool);
    check(await http().delete(`/documents/${docs.Deleted}`).set('Authorization', await bearer('SchoolAdmin')), 200);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await prisma.conversation.deleteMany({ where: { title: { startsWith: tag } } });
    await prisma.user.deleteMany({ where: { email: { startsWith: `${tag}-`.toLowerCase() } } });
    await prisma.school.deleteMany({ where: { name: { startsWith: tag } } });
    for (const key of storageKeys) await storage.delete(key).catch(() => undefined);
    await app.close();
  });

  describe.each(ACTORS)('%s', (actor) => {
    it('lists exactly the documents in scope', async () => {
      expect(await listed(actor)).toEqual(MAY_OPEN[actor]);
    });

    it('finds exactly the documents in scope, and quotes only published ones', async () => {
      expect(await searched(actor)).toEqual({
        found: MAY_OPEN[actor],
        quoted: MAY_OPEN[actor].filter((doc) => doc !== 'Draft' && doc !== 'Unpublished'),
      });
    });

    it('opens, downloads and previews exactly the documents in scope', async () => {
      expect(await opened(actor, '')).toEqual(MAY_OPEN[actor]);
      expect(await opened(actor, '/download')).toEqual(MAY_OPEN[actor]);
      expect(await opened(actor, '/stream')).toEqual(MAY_OPEN[actor]);
    });

    it('gets chat answers only from documents in scope', async () => {
      for (const doc of DOCS) {
        const { answer } = await ask(actor, doc);
        const sources = cited(answer);
        if (!MAY_OPEN[actor].includes(doc) || doc === 'Draft' || doc === 'Unpublished') {
          // Drafts are never searched, not even for their managers.
          expect({ doc, sources, refused: answer.notEnoughEvidence }).toEqual({ doc, sources: [], refused: true });
        } else if (READERS.includes(actor)) {
          expect({ doc, sources }).toEqual({ doc, sources: [doc] });
        }
      }
    });
  });

  it.each(READERS)('%s sees only the spaces of the documents in scope', async (actor) => {
    expect(await listedSpaces(actor)).toEqual(MAY_OPEN[actor]);
  });

  describe('a change of rule', () => {
    it('is effective at once on every path, both ways', async () => {
      const wholeSchool = [{ type: 'school', id: schoolId }];
      const before = await ask('Student', 'School');
      expect(cited(before.answer)).toEqual(['School']);

      await setRules('School', [{ type: 'role', id: roles.STAFF }]);
      expect(await listed('Student')).toEqual(['Group']);
      expect(await listedSpaces('Student')).toEqual(['Group']);
      expect(await searched('Student')).toEqual({ found: ['Group'], quoted: ['Group'] });
      expect(await opened('Student', '')).toEqual(['Group']);
      expect(await opened('Student', '/download')).toEqual(['Group']);
      expect(cited((await ask('Student', 'School')).answer)).toEqual([]);
      // The earlier answer stays, with its source marked unavailable.
      const old = check(await get('Student', `${before.path}/${before.messageId}/status`), 200).body.answer;
      expect(old.citations).toEqual([expect.objectContaining({ documentId: docs.School, available: false })]);

      await setRules('School', wholeSchool);
      expect(await listed('Student')).toEqual(['School', 'Group']);
      expect(cited((await ask('Student', 'School')).answer)).toEqual(['School']);
    });

    it.each([
      ['withdrawn from the reader', 'School', 'Group'],
      ['deleted', 'School', 'Deleted'],
      ['reserved to another role', 'School', 'Role'],
    ] as const)('withholds an answer when the search index still returns a document %s', async (_case, space, stale) => {
      // The index follows the rules a few seconds later: it answers here from a document now out of scope.
      const actual = rag.query.bind(rag);
      const actor: Actor = stale === 'Group' ? 'Staff' : 'Student';
      vi.spyOn(rag, 'query').mockImplementation(async (query): Promise<RagAnswerResponse> => {
        const answer = await actual(query);
        return {
          ...answer,
          content: 'SECRET content [1]',
          citations: answer.citations.map((c) => ({
            ...c,
            documentId: docs[stale],
            versionId: versions[stale],
            excerpt: 'SECRET excerpt',
          })),
        };
      });
      const { answer, messageId } = await ask(actor, space);
      expect(answer).toMatchObject({ notEnoughEvidence: true, citations: [] });
      expect(answer.content).toContain('no longer available to you');
      // Nothing of the document is stored either.
      const stored = await prisma.message.findUniqueOrThrow({
        where: { id: messageId },
        include: { references: true, retrievedPassages: true },
      });
      expect(JSON.stringify(stored)).not.toContain('SECRET');
      expect(stored.references).toEqual([]);
    });
  });
});
