import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { TokenService } from '../src/auth/services/token.service.js';
import { PrismaService } from '../src/database/prisma.service.js';
import { RECONCILE_EVERY_MS } from '../src/mobile-sync/services/sync-feed.service.js';

interface Change {
  entityType: string;
  entityId: string;
  operation: 'upsert' | 'delete';
  data: Record<string, any> | null;
}
interface Page {
  changes: Change[];
  nextCursor: string;
  hasMore: boolean;
  reset: boolean;
}

/** A phone: it keeps what it was sent, and the cursor of the last page it saved. */
class Phone {
  readonly data = new Map<string, Record<string, any>>();
  /** Every change received, in order, as "type:id:operation". */
  received: string[] = [];
  cursor: string | undefined;

  constructor(
    private readonly fetchPage: (query: Record<string, string | number>) => Promise<{ status: number; body: Page }>,
    private readonly limit = 100,
  ) {}

  /** Asks for the next page without saving it: the answer of a connection that is cut. */
  async ask(): Promise<Page> {
    const res = await this.fetchPage({ limit: this.limit, ...(this.cursor ? { cursor: this.cursor } : {}) });
    expect({ status: res.status, body: res.status === 200 ? undefined : res.body }).toEqual({ status: 200 });
    return res.body;
  }

  save(page: Page): void {
    if (page.reset) this.data.clear();
    for (const { entityType, entityId, operation, data } of page.changes) {
      const key = `${entityType}:${entityId}`;
      this.received.push(`${key}:${operation}`);
      if (operation === 'delete') this.data.delete(key);
      else this.data.set(key, data!);
    }
    this.cursor = page.nextCursor;
  }

  async page(): Promise<Page> {
    const page = await this.ask();
    this.save(page);
    return page;
  }

  /** A whole sync. Returns what this sync received. */
  async sync(): Promise<string[]> {
    this.received = [];
    for (let i = 0; i < 100; i++) if (!(await this.page()).hasMore) return this.received;
    throw new Error('The sync never ends');
  }
}

/** Differential sync (#284): only the changes, deletions included, and a cut sync goes on where it stopped. */
describe('GET /mobile-sync/changes (e2e) (#284)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let tokens: TokenService;

  const stamp = Date.now();
  const tag = `E2E284${stamp}`;
  let schoolId = '';
  let spaceId = '';
  let otherSpaceId = '';
  const users: Record<'student' | 'other' | 'manager' | 'guest', string> = {} as never;

  const get = async (userId: string, query: Record<string, string | number> = {}) =>
    request(app.getHttpServer())
      .get('/mobile-sync/changes')
      .query(query)
      .set('Authorization', `Bearer ${(await tokens.issueAccessToken(userId)).accessToken}`);
  const phone = (user: keyof typeof users = 'student', limit?: number) => new Phone((q) => get(users[user], q), limit);

  const document = async (title: string, options: { status?: 'available' | 'ocr'; shared?: boolean; space?: string } = {}) => {
    const { status = 'available', shared = true, space = spaceId } = options;
    const doc = await prisma.document.create({ data: { spaceId: space, title: `${tag} ${title}` } });
    const version = await addVersion(doc.id, 1, status);
    if (shared) {
      await prisma.documentAccess.create({ data: { documentId: doc.id, targetType: 'school', targetId: schoolId, schoolId } });
    }
    return { id: doc.id, versionId: version };
  };
  const addVersion = async (documentId: string, versionNo: number, status: 'available' | 'ocr' | 'error') => {
    const { id } = await prisma.documentVersion.create({
      data: {
        documentId,
        versionNo,
        storageKey: `${tag}/${documentId}/${versionNo}`,
        mimeType: 'application/pdf',
        checksum: `${documentId}-${versionNo}`,
        status,
        ...(status === 'error' ? { statusError: 'SECRET REASON' } : {}),
      },
    });
    await prisma.document.update({ where: { id: documentId }, data: { currentVersionId: id } });
    return id;
  };
  const conversation = async (title: string, userId = users.student) =>
    (await prisma.conversation.create({ data: { userId, spaceId, title: `${tag} ${title}` } })).id;
  const message = async (conversationId: string, content: string, citedVersionId?: string) =>
    (
      await prisma.message.create({
        data: {
          conversationId,
          role: citedVersionId ? 'assistant' : 'user',
          content,
          status: 'done',
          ...(citedVersionId
            ? { references: { create: { documentVersionId: citedVersionId, marker: 1, pageOrImageId: 'page-3', excerpt: 'quote' } } }
            : {}),
        },
      })
    ).id;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
    await app.init();
    prisma = app.get(PrismaService);
    tokens = app.get(TokenService);

    schoolId = (await prisma.school.create({ data: { name: `${tag} School` } })).id;
    const roleOf = { student: 'STUDENT', other: 'STUDENT', manager: 'CONTENT_MANAGER', guest: 'PARENT_GUEST' } as const;
    for (const key of Object.keys(roleOf) as (keyof typeof roleOf)[]) {
      const { id: roleId } = await prisma.role.findUniqueOrThrow({ where: { name: roleOf[key] } });
      users[key] = (
        await prisma.user.create({
          data: {
            email: `${tag}-${key}@school.edu`.toLowerCase(),
            fullName: key,
            status: 'ACTIVE',
            assignments: { create: { schoolId, roleId } },
          },
        })
      ).id;
    }
  });

  // Each test starts with one shared space and nothing else.
  beforeEach(async () => {
    await prisma.space.deleteMany({ where: { schoolId } });
    await prisma.syncFeed.deleteMany({ where: { userId: { in: Object.values(users) } } });
    spaceId = (await prisma.space.create({ data: { schoolId, name: `${tag} main` } })).id;
    otherSpaceId = (await prisma.space.create({ data: { schoolId, name: `${tag} second` } })).id;
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: { in: Object.values(users) } } });
    await prisma.school.deleteMany({ where: { id: schoolId } });
    await app.close();
  });

  it('sends everything the user can see the first time, parents first, and nothing the second time', async () => {
    const doc = await document('notes');
    await document('draft', { shared: false });
    await document('scan', { status: 'ocr' });
    const chat = await conversation('chat');
    const question = await message(chat, 'question');
    const answer = await message(chat, 'answer', doc.versionId);
    const saved = (await prisma.savedAnswer.create({ data: { userId: users.student, messageId: answer } })).id;
    await conversation('of someone else', users.other);

    const device = phone();
    const received = await device.sync();
    expect(received).toEqual([
      `space:${spaceId}:upsert`,
      `document:${doc.id}:upsert`,
      `conversation:${chat}:upsert`,
      ...[question, answer].sort().map((id) => `message:${id}:upsert`),
      `saved_answer:${saved}:upsert`,
    ]);
    expect(device.data.get(`space:${spaceId}`)).toMatchObject({ id: spaceId, name: `${tag} main` });
    expect(device.data.get(`document:${doc.id}`)).toMatchObject({
      title: `${tag} notes`,
      currentVersion: { id: doc.versionId },
      versions: [{ id: doc.versionId, status: 'available' }],
    });
    expect(device.data.get(`conversation:${chat}`)).toMatchObject({ messageCount: 2, spaceName: `${tag} main` });
    expect(device.data.get(`message:${answer}`)).toMatchObject({
      content: 'answer',
      citations: [{ documentId: doc.id, marker: 1, pageOrImageId: 'page-3', available: true }],
    });
    expect(device.data.get(`saved_answer:${saved}`)).toMatchObject({ messageId: answer, conversationId: chat });

    expect(await device.sync()).toEqual([]);
  });

  it('sends only what changed, whatever the kind of data', async () => {
    const doc = await document('notes');
    const kept = await document('kept');
    const chat = await conversation('chat');
    await message(chat, 'question');
    const device = phone();
    await device.sync();

    await prisma.space.update({ where: { id: spaceId }, data: { name: `${tag} renamed` } });
    expect(await device.sync()).toEqual([`space:${spaceId}:upsert`, `conversation:${chat}:upsert`]);

    const v2 = await addVersion(doc.id, 2, 'available');
    expect(await device.sync()).toEqual([`document:${doc.id}:upsert`]);
    expect(device.data.get(`document:${doc.id}`)!.versions.map((v: { id: string }) => v.id)).toEqual([v2, doc.versionId]);

    const answer = await message(chat, 'answer', kept.versionId);
    expect(await device.sync()).toEqual([`conversation:${chat}:upsert`, `message:${answer}:upsert`]);

    // The answer did not change, but its source did.
    await prisma.document.update({ where: { id: kept.id }, data: { title: `${tag} new title` } });
    expect(await device.sync()).toEqual([`document:${kept.id}:upsert`, `message:${answer}:upsert`]);

    const saved = (await prisma.savedAnswer.create({ data: { userId: users.student, messageId: answer } })).id;
    expect(await device.sync()).toEqual([`saved_answer:${saved}:upsert`]);
    expect(await device.sync()).toEqual([]);
  });

  it('tells the phone what to remove', async () => {
    const doc = await document('notes');
    const elsewhere = await document('elsewhere', { space: otherSpaceId });
    const chat = await conversation('chat');
    const answer = await message(chat, 'answer', doc.versionId);
    const saved = (await prisma.savedAnswer.create({ data: { userId: users.student, messageId: answer } })).id;
    const device = phone();
    await device.sync();

    await prisma.savedAnswer.delete({ where: { id: saved } });
    expect(await device.sync()).toEqual([`saved_answer:${saved}:delete`]);

    await prisma.document.update({ where: { id: doc.id }, data: { deletedAt: new Date() } });
    // It was the only document of the space. The answer stays, with a source that no longer opens.
    expect(await device.sync()).toEqual([`space:${spaceId}:delete`, `document:${doc.id}:delete`, `message:${answer}:upsert`]);
    expect(device.data.get(`message:${answer}`)!.citations).toMatchObject([{ available: false, unavailableReason: 'removed' }]);

    await prisma.space.update({ where: { id: otherSpaceId }, data: { deletedAt: new Date() } });
    expect(await device.sync()).toEqual([`space:${otherSpaceId}:delete`, `document:${elsewhere.id}:delete`]);

    await prisma.conversation.update({ where: { id: chat }, data: { deletedAt: new Date() } });
    expect(await device.sync()).toEqual([`conversation:${chat}:delete`, `message:${answer}:delete`]);
    expect(device.data.size).toBe(0);
    expect(await device.sync()).toEqual([]);

    // A new phone has nothing to remove, and what comes back is sent again.
    expect(await phone().sync()).toEqual([]);
    await prisma.document.update({ where: { id: doc.id }, data: { deletedAt: null } });
    expect(await device.sync()).toEqual([`space:${spaceId}:upsert`, `document:${doc.id}:upsert`]);
  });

  it('resumes after a cut without a duplicate or a hole', async () => {
    const docs = await Promise.all(Array.from({ length: 5 }, (_, i) => document(`d${i}`)));
    const chat = await conversation('chat');
    await message(chat, 'question');

    const device = phone('student', 3);
    await device.page();
    // The answer never reaches the phone: it asks again with the cursor it has, and gets the same page.
    const lost = await device.ask();
    expect(await device.ask()).toEqual(lost);
    while ((await device.page()).hasMore);
    expect(device.received).toHaveLength(8);
    expect(new Set(device.received).size).toBe(8);

    // The same in a later sync.
    await prisma.document.updateMany({ where: { id: { in: docs.map((d) => d.id) } }, data: { author: 'New', updatedAt: new Date() } });
    device.received = [];
    await device.page();
    await device.ask();
    while ((await device.page()).hasMore);
    expect(device.received).toEqual(docs.map((d) => `document:${d.id}:upsert`).sort());
  });

  it('resumes long after the cut, with what changed in between', async () => {
    const docs = await Promise.all(Array.from({ length: 4 }, (_, i) => document(`d${i}`)));
    docs.sort((a, b) => (a.id < b.id ? -1 : 1));
    const device = phone('student', 2);
    await device.page(); // the space and the first document

    await prisma.document.update({ where: { id: docs[0].id }, data: { title: `${tag} edited` } });
    await prisma.document.update({ where: { id: docs[3].id }, data: { deletedAt: new Date() } });
    const chat = await conversation('new chat');
    const question = await message(chat, 'question');
    await prisma.syncFeed.update({
      where: { userId: users.student },
      data: { reconciledAt: new Date(Date.now() - RECONCILE_EVERY_MS) },
    });

    while ((await device.page()).hasMore);
    expect([...device.data.keys()].sort()).toEqual(
      [`space:${spaceId}`, ...docs.slice(0, 3).map((d) => `document:${d.id}`), `conversation:${chat}`, `message:${question}`].sort(),
    );
    expect(device.data.get(`document:${docs[0].id}`)).toMatchObject({ title: `${tag} edited` });
    // The new conversation came before its message.
    const order = device.received.filter((r) => /^(conversation|message):/.test(r));
    expect(order).toEqual([`conversation:${chat}:upsert`, `message:${question}:upsert`]);
    expect(await device.sync()).toEqual([]);
  });

  it('never sends a document lost while the pages are being read', async () => {
    const docs = await Promise.all(Array.from({ length: 3 }, (_, i) => document(`d${i}`)));
    docs.sort((a, b) => (a.id < b.id ? -1 : 1));
    const device = phone('student', 2);
    await device.page();
    await prisma.documentAccess.deleteMany({ where: { documentId: docs[2].id } });
    await device.page();
    expect(device.data.has(`document:${docs[1].id}`)).toBe(true);
    expect(device.received).toContain(`document:${docs[2].id}:delete`);
    expect(device.data.has(`document:${docs[2].id}`)).toBe(false);
  });

  it('keeps each phone of a user at its own place, also when they sync together', async () => {
    const doc = await document('notes');
    const [first, second] = [phone(), phone()];
    // The list does not exist yet: both phones create it at the same time.
    await Promise.all([first.sync(), second.sync()]);
    const more = await document('more');
    await first.sync();
    await prisma.document.update({ where: { id: doc.id }, data: { title: `${tag} edited` } });
    const [a, b] = await Promise.all([first.sync(), second.sync()]);
    expect(a).toEqual([`document:${doc.id}:upsert`]);
    expect(b).toEqual([doc.id, more.id].sort().map((id) => `document:${id}:upsert`));
    expect([...first.data]).toEqual(expect.arrayContaining([...second.data]));
  });

  it('gives a manager every document and version, and a reader only what is ready', async () => {
    const doc = await document('notes');
    const failed = await addVersion(doc.id, 2, 'error');
    const draft = await document('draft', { shared: false, status: 'ocr' });

    const manager = phone('manager');
    await manager.sync();
    expect(manager.data.get(`document:${doc.id}`)).toMatchObject({
      currentVersion: { id: failed, statusError: 'SECRET REASON' },
      versions: [{ id: failed }, { id: doc.versionId }],
    });
    expect(manager.data.has(`document:${draft.id}`)).toBe(true);
    expect(manager.data.has(`space:${otherSpaceId}`)).toBe(true);

    const reader = phone();
    await reader.sync();
    expect(reader.data.get(`document:${doc.id}`)).toMatchObject({ currentVersion: { id: doc.versionId }, versions: [{ id: doc.versionId }] });
    expect(JSON.stringify([...reader.data])).not.toContain('SECRET');
    expect(reader.data.has(`document:${draft.id}`)).toBe(false);
  });

  it('starts again from the beginning with a cursor of another list', async () => {
    await document('notes');
    const other = phone('other');
    await other.sync();
    const res = await get(users.student, { cursor: other.cursor! });
    expect(res.body).toMatchObject({ reset: true, hasMore: false });
    expect(res.body.changes).toHaveLength(2);

    const device = phone();
    await device.sync();
    await prisma.syncFeed.delete({ where: { userId: users.student } });
    expect(await device.page()).toMatchObject({ reset: true });
    expect(device.data.size).toBe(2);
    expect(await device.page()).toMatchObject({ reset: false, changes: [] });
  });

  it('refuses a bad cursor or limit, no token, and a role without sync', async () => {
    const bad: Record<string, string>[] = [{ cursor: 'nope' }, { cursor: '' }, { limit: '0' }, { limit: '201' }, { limit: 'x' }, { userId: users.other }];
    for (const query of bad) {
      expect({ query, status: (await get(users.student, query)).status }).toEqual({ query, status: 400 });
    }
    expect((await request(app.getHttpServer()).get('/mobile-sync/changes')).status).toBe(401);
    expect((await get(users.guest)).status).toBe(403);
    expect((await get(users.student)).headers['cache-control']).toBe('private, no-store');
  });
});
