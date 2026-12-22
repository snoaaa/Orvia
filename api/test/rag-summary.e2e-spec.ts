import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import { TokenService } from '../src/auth/services/token.service.js';
import { PrismaService } from '../src/database/prisma.service.js';

/**
 * Chat assistant metrics for the dashboard (#130): totals and series from rag_request_metrics and answer_reports,
 * scoped like the monitoring pages. Each school gets its own metrics, so the expected numbers are exact for a
 * school admin (other suites may add metrics to other schools, never to these).
 */
describe('RAG summary (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let tokens: TokenService;
  const stamp = Date.now();
  const schools = { A: '', B: '' };
  const ids: Record<string, string> = {};
  let platformAdminId = '';

  const http = () => request(app.getHttpServer());
  const bearer = async (id: string) => `Bearer ${(await tokens.issueAccessToken(id)).accessToken}`;
  const get = async (as: string, query: Record<string, string> = {}) =>
    http().get('/rag-performance/summary').query(query).set('Authorization', await bearer(as));
  const check = <T extends { status: number; body: unknown }>(res: T, status: number): T => {
    expect({ status: res.status, body: res.body }).toMatchObject({ status });
    return res;
  };
  const today = () => new Date().toISOString().slice(0, 10);

  async function user(key: string, school: keyof typeof schools, roleName: string) {
    const role = await prisma.role.findUniqueOrThrow({ where: { name: roleName } });
    const created = await prisma.user.create({
      data: { email: `e2e-ragsum-${key.toLowerCase()}-${stamp}@school.edu`, fullName: key, status: 'ACTIVE' },
    });
    await prisma.userAssignment.create({ data: { userId: created.id, schoolId: schools[school], roleId: role.id } });
    ids[key] = created.id;
  }

  /** One answered request per entry, in a conversation of `school`; `reported` answers get a report. */
  async function requests(
    school: keyof typeof schools,
    owner: string,
    entries: { latency: number; status?: string; notEnough?: boolean; reported?: boolean; daysAgo?: number }[],
  ) {
    const space = await prisma.space.create({ data: { schoolId: schools[school], name: `RagSum ${school} ${stamp}` } });
    const conversation = await prisma.conversation.create({ data: { userId: ids[owner], spaceId: space.id, title: 'Chat' } });
    for (const entry of entries) {
      const at = new Date(Date.now() - (entry.daysAgo ?? 0) * 86_400_000);
      const message = await prisma.message.create({
        data: { conversationId: conversation.id, role: 'assistant', content: 'Answer', status: 'done', createdAt: at },
      });
      await prisma.ragRequestMetric.create({
        data: {
          messageId: message.id,
          modelUsed: 'mock-rag-v1',
          latencyTotalMs: entry.latency,
          status: entry.status ?? 'success',
          insufficientEvidence: entry.notEnough ?? false,
          createdAt: at,
        },
      });
      if (entry.reported) {
        await prisma.answerReport.create({
          data: { messageId: message.id, userId: ids[owner], reason: 'incorrect_citation', createdAt: at },
        });
      }
    }
  }

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
    await app.init();
    prisma = app.get(PrismaService);
    tokens = app.get(TokenService);

    schools.A = (await prisma.school.create({ data: { name: `Test E2E RagSum School A ${stamp}` } })).id;
    schools.B = (await prisma.school.create({ data: { name: `Test E2E RagSum School B ${stamp}` } })).id;
    await user('AdminA', 'A', 'SCHOOL_ADMIN');
    await user('AdminB', 'B', 'SCHOOL_ADMIN');
    await user('StudentA', 'A', 'STUDENT');
    await user('StudentB', 'B', 'STUDENT');
    platformAdminId = (
      await prisma.user.findFirstOrThrow({
        where: { assignments: { some: { role: { name: 'PLATFORM_ADMIN' }, deletedAt: null } } },
      })
    ).id;

    // School A: 4 requests today (1 error, 1 "not enough evidence", 1 reported), 1 three days ago, 1 forty days ago.
    await requests('A', 'StudentA', [
      { latency: 1000 },
      { latency: 2000, status: 'error' },
      { latency: 3000, notEnough: true },
      { latency: 4000, reported: true },
      { latency: 500, daysAgo: 3 },
      { latency: 9000, daysAgo: 40 },
    ]);
    // School B: 2 requests today.
    await requests('B', 'StudentB', [{ latency: 100 }, { latency: 300, reported: true }]);
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { email: { contains: `-${stamp}@school.edu` } } });
    await prisma.school.deleteMany({ where: { name: { contains: 'Test E2E RagSum School' } } });
    await app.close();
  });

  it("gives a school admin their school's totals over the last 7 days, with one point per day", async () => {
    const res = check(await get(ids.AdminA), 200).body;
    expect(res).toMatchObject({ range: '7d', scope: 'school' });
    expect(res.totals).toMatchObject({
      requests: 5,
      errors: 1,
      errorRate: 0.2,
      avgLatencyMs: 2100,
      // Nearest rank: ceil(0.95 * 5) = 5th of [500, 1000, 2000, 3000, 4000].
      p95LatencyMs: 4000,
      notEnoughEvidence: 1,
      notEnoughEvidenceRate: 0.2,
      reports: 1,
    });
    expect(res.series).toHaveLength(7);
    expect(res.series.at(-1)).toMatchObject({ bucket: today(), requests: 4, errors: 1, avgLatencyMs: 2500, reports: 1 });
    expect(res.series.reduce((sum: number, p: { requests: number }) => sum + p.requests, 0)).toBe(5);
  });

  it('covers longer periods', async () => {
    expect(check(await get(ids.AdminA, { range: '30d' }), 200).body.totals.requests).toBe(5);
    const year = check(await get(ids.AdminA, { range: '12m' }), 200).body;
    expect(year.totals.requests).toBe(6);
    expect(year.series).toHaveLength(12);
  });

  it("never counts another school's requests", async () => {
    expect(check(await get(ids.AdminB), 200).body.totals).toMatchObject({ requests: 2, reports: 1, avgLatencyMs: 200 });
    expect(check(await get(ids.AdminA, { schoolId: schools.B }), 200).body.totals.requests).toBe(0);
  });

  it('lets a platform admin pick a school, and see them all', async () => {
    const a = check(await get(platformAdminId, { schoolId: schools.A }), 200).body;
    expect(a).toMatchObject({ scope: 'platform', totals: { requests: 5 } });
    const all = check(await get(platformAdminId), 200).body;
    expect(all.totals.requests).toBeGreaterThanOrEqual(7);
    // The platform's own school has a fixed, non-RFC id: it must still be accepted.
    const platformSchool = '00000000-0000-0000-0000-000000000001';
    expect(check(await get(platformAdminId, { schoolId: platformSchool }), 200).body.totals).toBeDefined();
  });

  it('refuses students, bad filters, and requires a token', async () => {
    check(await get(ids.StudentA), 403);
    check(await get(ids.AdminA, { range: '1y' }), 400);
    check(await get(ids.AdminA, { schoolId: 'abc' }), 400);
    await http().get('/rag-performance/summary').expect(401);
  });
});
