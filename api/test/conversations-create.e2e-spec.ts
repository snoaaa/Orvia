import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import { TokenService } from '../src/auth/services/token.service.js';
import { PrismaService } from '../src/database/prisma.service.js';

/**
 * POST /conversations (#121): start a conversation thread that can then be asked questions.
 * - Persists the conversation owned by the authenticated user and returns the stored entity.
 * - The userId in the body must be the caller (403 otherwise).
 * - The space must exist and be visible to the caller (same rule as the space list):
 *   managers see every active space of their school; students/staff see a space only when it holds
 *   at least one available document published to them (drafts do not make a space visible).
 * - Title trimmed, 1..191 chars; unknown fields rejected.
 */
describe('Start a conversation (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let tokens: TokenService;
  const stamp = Date.now();

  let schoolId = '';
  let otherSchoolId = '';
  let spaceId = '';
  let otherSpaceId = '';
  const roles: Record<string, string> = {};
  const users: Record<string, string> = {};
  const createdConversationIds: string[] = [];
  let platformAdminId = '';

  const http = () => request(app.getHttpServer());
  const bearer = async (id: string) => `Bearer ${(await tokens.issueAccessToken(id)).accessToken}`;
  const check = <T extends { status: number; body: unknown }>(res: T, status: number): T => {
    expect({ status: res.status, body: res.body }).toMatchObject({ status });
    return res;
  };

  async function createUser(
    key: string,
    roleName: string,
    school = schoolId,
    opts: { status?: 'ACTIVE' | 'SUSPENDED' } = {},
  ) {
    const created = await prisma.user.create({
      data: {
        email: `e2e-conv-create-${key.toLowerCase()}-${stamp}@school.edu`,
        fullName: key,
        status: opts.status ?? 'ACTIVE',
      },
    });
    await prisma.userAssignment.create({
      data: { userId: created.id, schoolId: school, roleId: roles[roleName] },
    });
    users[key] = created.id;
    return created.id;
  }

  /** A processed version (status available) + a school-wide publication rule, without the RAG stack. */
  async function seedPublishedDocument(space: string, ownerSchool: string, title: string) {
    const doc = await prisma.document.create({ data: { spaceId: space, title: `${title} ${stamp}` } });
    const version = await prisma.documentVersion.create({
      data: {
        documentId: doc.id,
        storageKey: `e2e-121/${stamp}/${doc.id}.txt`,
        mimeType: 'text/plain',
        checksum: `sha-${doc.id}`,
        status: 'available',
      },
    });
    await prisma.document.update({ where: { id: doc.id }, data: { currentVersionId: version.id } });
    await prisma.documentAccess.create({
      data: { documentId: doc.id, targetType: 'school', targetId: ownerSchool, schoolId: ownerSchool },
    });
    return doc.id;
  }

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
    await app.init();
    prisma = app.get(PrismaService);
    tokens = app.get(TokenService);

    for (const r of await prisma.role.findMany()) roles[r.name] = r.id;

    schoolId = (await prisma.school.create({ data: { name: `E2E Conv Create School ${stamp}` } })).id;
    otherSchoolId = (await prisma.school.create({ data: { name: `E2E Conv Create Other School ${stamp}` } })).id;
    spaceId = (await prisma.space.create({ data: { schoolId, name: `Space ${stamp}` } })).id;
    otherSpaceId = (await prisma.space.create({ data: { schoolId: otherSchoolId, name: `Other Space ${stamp}` } })).id;

    const pa = await prisma.user.findFirstOrThrow({
      where: { assignments: { some: { role: { name: 'PLATFORM_ADMIN' }, deletedAt: null } } },
    });
    platformAdminId = pa.id;

    await createUser('StudentA', 'STUDENT');
    await createUser('StudentB', 'STUDENT', otherSchoolId);
    await createUser('SuspendedA', 'STUDENT', schoolId, { status: 'SUSPENDED' });

    // Space A is visible to StudentA only because of this published document.
    await seedPublishedDocument(spaceId, schoolId, 'Published A');
  });

  afterAll(async () => {
    await prisma.conversation.deleteMany({ where: { id: { in: createdConversationIds } } });
    await prisma.document.deleteMany({ where: { spaceId: { in: [spaceId, otherSpaceId] } } });
    await prisma.space.deleteMany({ where: { id: { in: [spaceId, otherSpaceId] } } });
    const userIds = Object.values(users).filter((id) => id !== platformAdminId);
    if (userIds.length > 0) {
      await prisma.userAssignment.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
    await prisma.school.deleteMany({ where: { id: { in: [schoolId, otherSchoolId] } } });
    await app.close();
  });

  describe('access control', () => {
    it('rejects unauthenticated requests with 401', async () => {
      await http().post('/conversations').send({ userId: 'x', spaceId: 'y', title: 'z' }).expect(401);
    });

    it('rejects suspended users with 403', async () => {
      check(
        await http()
          .post('/conversations')
          .set('Authorization', await bearer(users.SuspendedA))
          .send({ userId: users.SuspendedA, spaceId, title: 'Suspended' }),
        403,
      );
    });
  });

  describe('creation', () => {
    it('persists a conversation for the caller in a visible space and lists it right away', async () => {
      const res = check(
        await http()
          .post('/conversations')
          .set('Authorization', await bearer(users.StudentA))
          .send({ userId: users.StudentA, spaceId, title: '  My first chat  ' }),
        201,
      );
      createdConversationIds.push(res.body.id as string);

      expect(res.body).toMatchObject({ userId: users.StudentA, spaceId, title: 'My first chat' });
      expect(res.body.spaceName).toBe(`Space ${stamp}`);
      expect(typeof res.body.id).toBe('string');

      const stored = await prisma.conversation.findUniqueOrThrow({ where: { id: res.body.id as string } });
      expect(stored).toMatchObject({ userId: users.StudentA, spaceId, title: 'My first chat', deletedAt: null });

      const list = check(await http().get('/conversations').set('Authorization', await bearer(users.StudentA)), 200);
      expect(list.body.data.map((c: { id: string }) => c.id)).toContain(res.body.id);
      const detail = check(
        await http().get(`/conversations/${res.body.id as string}`).set('Authorization', await bearer(users.StudentA)),
        200,
      );
      expect(detail.body).toMatchObject({ id: res.body.id, title: 'My first chat', messages: [] });
    });

    it('rejects creating a conversation for another user with 403', async () => {
      const res = check(
        await http()
          .post('/conversations')
          .set('Authorization', await bearer(users.StudentA))
          .send({ userId: users.StudentB, spaceId, title: 'Not mine' }),
        403,
      );
      expect(res.body.id).toBeUndefined();
    });

    it('answers 404 for an unknown space or a space of another school, while a platform admin sees any active space', async () => {
      check(
        await http()
          .post('/conversations')
          .set('Authorization', await bearer(users.StudentA))
          .send({ userId: users.StudentA, spaceId: '00000000-0000-4000-8000-000000000000', title: 'Ghost' }),
        404,
      );
      check(
        await http()
          .post('/conversations')
          .set('Authorization', await bearer(users.StudentA))
          .send({ userId: users.StudentA, spaceId: otherSpaceId, title: 'Other school' }),
        404,
      );

      const adminRes = check(
        await http()
          .post('/conversations')
          .set('Authorization', await bearer(platformAdminId))
          .send({ userId: platformAdminId, spaceId: otherSpaceId, title: 'Admin chat' }),
        201,
      );
      createdConversationIds.push(adminRes.body.id as string);
      expect(adminRes.body.spaceId).toBe(otherSpaceId);
    });

    it('keeps a student out of a space until a document is published to them, then allows it', async () => {
      // Space B belongs to the other school and has no document yet: invisible to StudentA.
      check(
        await http()
          .post('/conversations')
          .set('Authorization', await bearer(users.StudentA))
          .send({ userId: users.StudentA, spaceId: otherSpaceId, title: 'Blind' }),
        404,
      );

      // An available version without any access rule is still a draft: it publishes nothing.
      const draft = await prisma.document.create({ data: { spaceId: otherSpaceId, title: `Draft ${stamp}` } });
      const draftVersion = await prisma.documentVersion.create({
        data: {
          documentId: draft.id,
          storageKey: `e2e-121/${stamp}/${draft.id}.txt`,
          mimeType: 'text/plain',
          checksum: `sha-${draft.id}`,
          status: 'available',
        },
      });
      await prisma.document.update({ where: { id: draft.id }, data: { currentVersionId: draftVersion.id } });
      check(
        await http()
          .post('/conversations')
          .set('Authorization', await bearer(users.StudentA))
          .send({ userId: users.StudentA, spaceId: otherSpaceId, title: 'Still blind' }),
        404,
      );

      // Published to the other school only: still invisible to StudentA, visible to StudentB of that school.
      await seedPublishedDocument(otherSpaceId, otherSchoolId, 'Published B');
      check(
        await http()
          .post('/conversations')
          .set('Authorization', await bearer(users.StudentA))
          .send({ userId: users.StudentA, spaceId: otherSpaceId, title: 'Other school doc' }),
        404,
      );
      const res = check(
        await http()
          .post('/conversations')
          .set('Authorization', await bearer(users.StudentB))
          .send({ userId: users.StudentB, spaceId: otherSpaceId, title: 'My school' }),
        201,
      );
      createdConversationIds.push(res.body.id as string);
      expect(res.body.spaceId).toBe(otherSpaceId);
    });

    it('validates the title, required fields and rejects unknown fields with 400', async () => {
      const send = async (body: unknown) =>
        http().post('/conversations').set('Authorization', await bearer(users.StudentA)).send(body as object);

      check(await send({ userId: users.StudentA, spaceId, title: '   ' }), 400);
      check(await send({ userId: users.StudentA, spaceId, title: 'a'.repeat(192) }), 400);
      check(await send({ userId: users.StudentA, spaceId, title: 'Ok', extra: true }), 400);
      check(await send({ userId: users.StudentA, spaceId }), 400);
      check(await send({ userId: '   ', spaceId, title: 'Ok' }), 400);
      check(await send({ userId: 'not-a-uuid', spaceId, title: 'Ok' }), 400);
      check(await send({ userId: users.StudentA, spaceId: 'not-a-uuid', title: 'Ok' }), 400);
    });
  });
});
