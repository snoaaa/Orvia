import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import { TokenService } from '../src/auth/services/token.service.js';
import { PrismaService } from '../src/database/prisma.service.js';
import { STORAGE_SERVICE } from '../src/storage/storage.constants.js';
import type { StorageService } from '../src/storage/storage.service.js';

/**
 * Staff with the document-management right manage the documents of their schools and nothing else; staff without
 * it are refused everywhere (#276). Every management route is tried by each kind of staff, in both schools.
 */
describe('Document management by staff (e2e) (#276)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let tokens: TokenService;
  let storage: StorageService;
  const stamp = Date.now();
  type School = 'A' | 'B';
  const schools = { A: '', B: '' };
  const spaces = { A: '', B: '' };
  const ids: Record<string, string> = {};
  const storageKeys: string[] = [];
  let files = 0;

  /** Different content each time: the same file twice in a space is a duplicate. */
  const file = () => Buffer.from(`# Staff ${stamp}\n\nFile ${++files}.`);
  const BASE_PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
    'base64',
  );
  const imageFile = () => Buffer.concat([BASE_PNG, Buffer.from(`staff-img-${++files}`)]);

  /** A failed document of `school` with one version and one publication rule. */
  async function document(school: School) {
    const doc = await prisma.document.create({ data: { spaceId: spaces[school], title: `Staff doc ${stamp}` } });
    const storageKey = `e2e-276/${stamp}/${doc.id}.md`;
    await storage.save(storageKey, 'content');
    storageKeys.push(storageKey);
    const version = await prisma.documentVersion.create({
      data: {
        documentId: doc.id,
        storageKey,
        mimeType: 'text/markdown',
        checksum: `sha-${doc.id}`,
        status: 'error',
        statusError: 'Unreadable',
      },
    });
    await prisma.document.update({ where: { id: doc.id }, data: { currentVersionId: version.id } });
    const rule = await prisma.documentAccess.create({
      data: { documentId: doc.id, schoolId: schools[school], targetType: 'user', targetId: ids.Reader, userId: ids.Reader },
    });
    return { id: doc.id, versionId: version.id, ruleId: rule.id };
  }

  type Target = Awaited<ReturnType<typeof document>> & { school: School };
  /** Every route that manages documents, with a valid request for `t` and the answer when it is allowed. */
  const ROUTES: [string, number, (t: Target) => request.Test][] = [
    ['validate a file', 201, (t) => post(`/documents/spaces/${spaces[t.school]}/validate-file`).attach('file', file(), 'v.md')],
    ['upload', 201, (t) => post(`/documents/spaces/${spaces[t.school]}/upload`).attach('file', file(), 'u.md')],
    ['upload an image', 201, (t) => post(`/documents/spaces/${spaces[t.school]}/upload-image`).attach('file', imageFile(), 'img.png')],
    ['reindex a space', 202, (t) => post(`/documents/spaces/${spaces[t.school]}/reindex`).send({})],
    ['create', 201, (t) => post('/documents').send({ spaceId: spaces[t.school], title: `Created ${stamp}`, url: 'https://school.edu/file.pdf' })],
    ['edit', 200, (t) => http().patch(`/documents/${t.id}`).send({ title: 'Edited' })],
    ['replace', 201, (t) => post(`/documents/${t.id}/replace`).attach('file', file(), 'r.md')],
    ['add a version', 201, (t) => post(`/documents/${t.id}/versions`).attach('file', file(), 'n.md')],
    ['list the versions', 200, (t) => http().get(`/documents/${t.id}/versions`)],
    ['see the processing', 200, (t) => http().get(`/documents/${t.id}/status`)],
    ['retry', 202, (t) => post(`/documents/${t.id}/retry`)],
    ['retry a version', 202, (t) => post(`/documents/versions/${t.versionId}/retry`)],
    ['list the access rules', 200, (t) => http().get(`/documents/${t.id}/access`)],
    ['list the access targets', 200, (t) => http().get(`/documents/${t.id}/access/options`)],
    ['publish', 201, (t) => post(`/documents/${t.id}/access`).send({ rules: [{ type: 'school', id: schools[t.school] }] })],
    ['replace the access rules', 200, (t) => http().put(`/documents/${t.id}/access`).send({ rules: [] })],
    ['remove an access rule', 204, (t) => http().delete(`/documents/${t.id}/access/${t.ruleId}`)],
    ['delete', 200, (t) => http().delete(`/documents/${t.id}`)],
  ];

  const http = () => request(app.getHttpServer());
  const post = (url: string) => http().post(url);
  const send = async (key: string, req: request.Test) =>
    req.set('Authorization', `Bearer ${(await tokens.issueAccessToken(ids[key])).accessToken}`);

  /** Everything a management route could change in `school`. */
  const snapshot = async (school: School) =>
    JSON.stringify(
      await prisma.document.findMany({
        where: { spaceId: spaces[school] },
        include: { versions: { orderBy: { id: 'asc' } }, access: { orderBy: { id: 'asc' } } },
        orderBy: { id: 'asc' },
      }),
    );

  async function user(key: string, roles: Partial<Record<School, string>>) {
    const created = await prisma.user.create({
      data: { email: `e2e-staff-${key.toLowerCase()}-${stamp}@school.edu`, fullName: key, status: 'ACTIVE' },
    });
    ids[key] = created.id;
    for (const [school, roleId] of Object.entries(roles)) {
      await prisma.userAssignment.create({ data: { userId: created.id, schoolId: schools[school as School], roleId } });
    }
  }

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
    await app.init();
    prisma = app.get(PrismaService);
    tokens = app.get(TokenService);
    storage = app.get(STORAGE_SERVICE);

    for (const school of ['A', 'B'] as const) {
      schools[school] = (await prisma.school.create({ data: { name: `Test E2E Staff School ${school} ${stamp}` } })).id;
      spaces[school] = (await prisma.space.create({ data: { schoolId: schools[school], name: `Staff ${stamp}` } })).id;
    }
    const makeRole = async (key: string, codes: string[]) => {
      const role = await prisma.role.create({ data: { name: `E2E Staff ${key} ${stamp}`, scope: 'school' } });
      const permissions = await prisma.permission.findMany({ where: { code: { in: codes } } });
      expect(permissions).toHaveLength(codes.length);
      await prisma.rolePermission.createMany({ data: permissions.map((p) => ({ roleId: role.id, permissionId: p.id })) });
      return role.id;
    };
    const reading = ['spaces:read', 'documents:read'];
    const staff = await makeRole('plain', reading);
    const manager = await makeRole('manager', [...reading, 'documents:manage']);
    const partial = await makeRole('partial', [
      ...reading,
      'documents:create',
      'documents:update',
      'documents:delete',
      'documents:publish',
      'documents:manage_access',
      'spaces:create',
    ]);
    await user('Reader', { A: staff, B: staff });
    await user('Manager', { A: manager });
    // The right in one school must not follow them to the other one.
    await user('ManagerAStaffB', { A: manager, B: staff });
    await user('Staff', { A: staff });
    await user('Partial', { A: partial });
  });

  afterAll(async () => {
    const stored = await prisma.documentVersion.findMany({
      where: { document: { spaceId: { in: Object.values(spaces) } } },
      select: { storageKey: true },
    });
    for (const key of [...storageKeys, ...stored.map((v) => v.storageKey)]) await storage.delete(key).catch(() => undefined);
    await prisma.user.deleteMany({ where: { email: { endsWith: `-${stamp}@school.edu` } } });
    await prisma.school.deleteMany({ where: { id: { in: Object.values(schools) } } });
    await prisma.role.deleteMany({ where: { name: { startsWith: 'E2E Staff ', endsWith: ` ${stamp}` } } });
    await app.close();
  });

  describe.each(ROUTES)('%s', (_name, allowed, call) => {
    it.each(['Manager', 'ManagerAStaffB'])('%s can in their school', async (key) => {
      const res = await send(key, call({ ...(await document('A')), school: 'A' }));
      expect({ status: res.status, body: res.body }).toMatchObject({ status: allowed });
    });

    it.each([
      ['Manager', 'B'],
      ['ManagerAStaffB', 'B'],
      ['Staff', 'A'],
      ['Staff', 'B'],
      ['Partial', 'A'],
      ['Partial', 'B'],
    ] as [string, School][])('%s cannot in school %s, and nothing changes', async (key, school) => {
      const target = await document(school);
      const before = await snapshot(school);
      const res = await send(key, call({ ...target, school }));
      expect({ status: res.status, body: res.body }).toMatchObject({ status: 403 });
      expect(await snapshot(school)).toBe(before);
    });
  });

  it('losing the right applies to the next request', async () => {
    const target = await document('A');
    await user('Former', { A: (await prisma.role.findFirstOrThrow({ where: { name: `E2E Staff manager ${stamp}` } })).id });
    expect((await send('Former', http().patch(`/documents/${target.id}`).send({ title: 'Once' }))).status).toBe(200);
    const plain = await prisma.role.findFirstOrThrow({ where: { name: `E2E Staff plain ${stamp}` } });
    await prisma.userAssignment.updateMany({ where: { userId: ids.Former }, data: { roleId: plain.id } });
    expect((await send('Former', http().patch(`/documents/${target.id}`).send({ title: 'Twice' }))).status).toBe(403);
  });
});
