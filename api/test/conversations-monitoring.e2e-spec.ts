import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import { TokenService } from '../src/auth/services/token.service.js';
import { PrismaService } from '../src/database/prisma.service.js';

/**
 * Conversation monitoring (#129): admins list the conversations of their scope (metadata only) and read only the
 * reported answers. A school admin never sees another school's conversations.
 */
describe('Conversation monitoring (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let tokens: TokenService;
  const stamp = Date.now();
  const tag = `M${stamp}`;
  const schools = { A: '', B: '' };
  const spaces = { A: '', B: '' };
  const ids: Record<string, string> = {};
  const conv: Record<string, string> = {};
  const msg: Record<string, string> = {};
  let versionId = '';
  let platformAdminId = '';

  const http = () => request(app.getHttpServer());
  const bearer = async (id: string) => `Bearer ${(await tokens.issueAccessToken(id)).accessToken}`;
  const list = async (as: string, query: Record<string, string> = {}) =>
    http().get('/conversations/monitoring').query({ limit: '100', ...query }).set('Authorization', await bearer(as));
  const detail = async (as: string, id: string) =>
    http().get(`/conversations/monitoring/${id}`).set('Authorization', await bearer(as));
  const check = <T extends { status: number; body: unknown }>(res: T, status: number): T => {
    expect({ status: res.status, body: res.body }).toMatchObject({ status });
    return res;
  };
  /** The titles of this suite's conversations in a list answer, sorted. */
  const titles = (body: { data: { title: string }[] }) =>
    body.data
      .map((c) => c.title)
      .filter((t) => t.startsWith(tag))
      .map((t) => t.slice(tag.length + 1))
      .sort();

  async function user(key: string, school: keyof typeof schools, roleName: string, fullName = key) {
    const role = await prisma.role.findUniqueOrThrow({ where: { name: roleName } });
    const created = await prisma.user.create({
      data: { email: `e2e-monitor-${key.toLowerCase()}-${stamp}@school.edu`, fullName, status: 'ACTIVE' },
    });
    await prisma.userAssignment.create({ data: { userId: created.id, schoolId: schools[school], roleId: role.id } });
    ids[key] = created.id;
  }

  /** A conversation of `owner` with messages; answers listed in `reported` get one report each. */
  async function conversation(
    key: string,
    owner: string,
    space: keyof typeof spaces,
    turns: { question: string; answer: string; report?: string }[],
    updatedAt = new Date(),
  ) {
    const c = await prisma.conversation.create({
      data: { userId: ids[owner], spaceId: spaces[space], title: `${tag} ${key}` },
    });
    conv[key] = c.id;
    let t = Date.now() - 60_000;
    for (const [i, turn] of turns.entries()) {
      const q = await prisma.message.create({
        data: { conversationId: c.id, role: 'user', content: turn.question, status: 'done', createdAt: new Date(t++) },
      });
      const a = await prisma.message.create({
        data: {
          conversationId: c.id,
          role: 'assistant',
          content: turn.answer,
          modelUsed: 'mock-rag-v1',
          status: 'done',
          authSnapshot: {
            userId: ids[owner],
            schoolIds: [schools[space]],
            roleNames: ['STUDENT'],
            groupIds: [],
            allowAllSchools: false,
          },
          createdAt: new Date(t++),
          references: {
            create: [{ marker: 1, documentVersionId: versionId, pageOrImageId: 'page_3', excerpt: 'Rate of change' }],
          },
        },
      });
      msg[`${key}.q${i}`] = q.id;
      msg[`${key}.a${i}`] = a.id;
      if (turn.report) {
        await prisma.answerReport.create({
          data: { messageId: a.id, userId: ids[owner], reason: turn.report, feedback: 'Wrong page' },
        });
      }
    }
    // Activity date, set last (adding messages does not touch it, but be explicit).
    await prisma.conversation.update({ where: { id: c.id }, data: { updatedAt } });
  }

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
    await app.init();
    prisma = app.get(PrismaService);
    tokens = app.get(TokenService);

    schools.A = (await prisma.school.create({ data: { name: `Test E2E Monitor School A ${stamp}` } })).id;
    schools.B = (await prisma.school.create({ data: { name: `Test E2E Monitor School B ${stamp}` } })).id;
    spaces.A = (await prisma.space.create({ data: { schoolId: schools.A, name: `${tag} Maths` } })).id;
    spaces.B = (await prisma.space.create({ data: { schoolId: schools.B, name: `${tag} Physics` } })).id;
    const doc = await prisma.document.create({ data: { spaceId: spaces.A, title: `${tag} Calculus` } });
    versionId = (
      await prisma.documentVersion.create({
        data: { documentId: doc.id, versionNo: 1, storageKey: `e2e/${tag}.pdf`, mimeType: 'application/pdf', checksum: 'c', status: 'available' },
      })
    ).id;

    await user('AdminA', 'A', 'SCHOOL_ADMIN');
    await user('AdminB', 'B', 'SCHOOL_ADMIN');
    await user('StudentA', 'A', 'STUDENT', `Jane ${tag}`);
    await user('StudentA2', 'A', 'STUDENT', `Paul ${tag}`);
    await user('StudentB', 'B', 'STUDENT');
    platformAdminId = (
      await prisma.user.findFirstOrThrow({
        where: { assignments: { some: { role: { name: 'PLATFORM_ADMIN' }, deletedAt: null } } },
      })
    ).id;

    await conversation('Reported', 'StudentA', 'A', [
      { question: 'What is a derivative?', answer: 'A rate of change [1].', report: 'incorrect_citation' },
      { question: 'PRIVATE follow-up question', answer: 'PRIVATE unreported answer [1].' },
    ], new Date('2026-11-20T10:00:00Z'));
    await conversation('Quiet', 'StudentA2', 'A', [{ question: 'PRIVATE quiet question', answer: 'PRIVATE quiet answer' }], new Date('2026-10-05T10:00:00Z'));
    await conversation('OtherSchool', 'StudentB', 'B', [
      { question: 'Newton?', answer: 'Force [1].', report: 'hallucination' },
    ]);
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { email: { contains: `-${stamp}@school.edu` } } });
    await prisma.school.deleteMany({ where: { name: { contains: 'Test E2E Monitor School' } } });
    await app.close();
  });

  describe('the list', () => {
    it('a school admin sees the conversations of their school only, as metadata', async () => {
      const res = check(await list(ids.AdminA), 200);
      expect(titles(res.body)).toEqual(['Quiet', 'Reported']);
      const reported = res.body.data.find((c: { id: string }) => c.id === conv.Reported);
      expect(reported).toEqual({
        id: conv.Reported,
        title: `${tag} Reported`,
        user: { id: ids.StudentA, fullName: `Jane ${tag}`, email: `e2e-monitor-studenta-${stamp}@school.edu` },
        school: { id: schools.A, name: `Test E2E Monitor School A ${stamp}` },
        space: { id: spaces.A, name: `${tag} Maths` },
        messageCount: 4,
        reportCount: 1,
        createdAt: expect.any(String),
        updatedAt: '2026-11-20T10:00:00.000Z',
      });
      expect(JSON.stringify(res.body)).not.toContain('PRIVATE');
    });

    it("never shows another school's conversations, even when asked for that school", async () => {
      expect(titles(check(await list(ids.AdminB), 200).body)).toEqual(['OtherSchool']);
      expect(check(await list(ids.AdminA, { schoolId: schools.B }), 200).body).toMatchObject({ data: [], total: 0 });
    });

    it('a platform admin sees every school, and can pick one', async () => {
      expect(titles(check(await list(platformAdminId, { user: tag }), 200).body)).toEqual(['Quiet', 'Reported']);
      expect(titles(check(await list(platformAdminId), 200).body)).toEqual(['OtherSchool', 'Quiet', 'Reported']);
      expect(titles(check(await list(platformAdminId, { schoolId: schools.B }), 200).body)).toEqual(['OtherSchool']);
      expect(titles(check(await list(platformAdminId, { schoolId: '00000000-0000-0000-0000-000000000001' }), 200).body)).toEqual([]);
    });

    it('filters on reports, user and activity dates', async () => {
      expect(titles(check(await list(ids.AdminA, { reported: 'true' }), 200).body)).toEqual(['Reported']);
      expect(titles(check(await list(ids.AdminA, { reported: 'false' }), 200).body)).toEqual(['Quiet']);
      expect(titles(check(await list(ids.AdminA, { user: `paul ${tag}` }), 200).body)).toEqual(['Quiet']);
      expect(titles(check(await list(ids.AdminA, { from: '2026-11-01', to: '2026-11-20' }), 200).body)).toEqual(['Reported']);
      expect(titles(check(await list(ids.AdminA, { to: '2026-10-31' }), 200).body)).toEqual(['Quiet']);
      check(await list(ids.AdminA, { reported: 'yes' }), 400);
    });

    it('is refused to students and requires a token', async () => {
      check(await list(ids.StudentA), 403);
      await http().get('/conversations/monitoring').expect(401);
    });
  });

  describe('a conversation', () => {
    it('shows only the reported answers, with their question, citations and reports', async () => {
      const res = check(await detail(ids.AdminA, conv.Reported), 200);
      expect(res.body).toMatchObject({ id: conv.Reported, reportCount: 1, messageCount: 4 });
      expect(res.body.reportedAnswers).toHaveLength(1);
      expect(res.body.reportedAnswers[0]).toMatchObject({
        id: msg['Reported.a0'],
        content: 'A rate of change [1].',
        question: { id: msg['Reported.q0'], content: 'What is a derivative?' },
        citations: [expect.objectContaining({ marker: 1, documentName: `${tag} Calculus`, available: true })],
        authSnapshot: {
          userId: ids.StudentA,
          schoolIds: [schools.A],
          roleNames: ['STUDENT'],
          groupIds: [],
          allowAllSchools: false,
        },
        reports: [
          expect.objectContaining({
            reason: 'incorrect_citation',
            feedback: 'Wrong page',
            reporter: expect.objectContaining({ id: ids.StudentA }),
          }),
        ],
      });
      // The rest of the conversation is never sent.
      expect(JSON.stringify(res.body)).not.toContain('PRIVATE');
    });

    it('shows no text of a conversation without reports', async () => {
      const res = check(await detail(ids.AdminA, conv.Quiet), 200);
      expect(res.body.reportedAnswers).toEqual([]);
      expect(JSON.stringify(res.body)).not.toContain('PRIVATE');
    });

    it("answers 404 for another school's conversation, and lets a platform admin open any", async () => {
      check(await detail(ids.AdminA, conv.OtherSchool), 404);
      check(await detail(ids.AdminB, conv.Reported), 404);
      check(await detail(platformAdminId, conv.OtherSchool), 200);
      // A platform admin reads the snapshot stored with an answer in any school (#126).
      const otherSchool = check(await detail(platformAdminId, conv.OtherSchool), 200);
      expect(otherSchool.body.reportedAnswers[0].authSnapshot).toMatchObject({
        userId: ids.StudentB,
        schoolIds: [schools.B],
      });
      check(await detail(ids.AdminA, '00000000-0000-4000-8000-000000000000'), 404);
      check(await detail(ids.AdminA, 'abc'), 400);
      check(await detail(ids.StudentA, conv.Reported), 403);
    });
  });

  it('the reported answers list says who reported and in which conversation', async () => {
    const res = check(
      await http().get('/conversations/reports').query({ limit: '100' }).set('Authorization', await bearer(ids.AdminA)),
      200,
    );
    const report = res.body.data.find((r: { messageId: string }) => r.messageId === msg['Reported.a0']);
    expect(report).toMatchObject({
      conversationId: conv.Reported,
      conversationTitle: `${tag} Reported`,
      reporter: { id: ids.StudentA, fullName: `Jane ${tag}` },
    });
    expect(res.body.data.some((r: { messageId: string }) => r.messageId === msg['OtherSchool.a0'])).toBe(false);
  });
});
