import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import { TokenService } from '../src/auth/services/token.service.js';
import { PrismaService } from '../src/database/prisma.service.js';
import { STORAGE_SERVICE } from '../src/storage/storage.constants.js';
import { StorageService } from '../src/storage/storage.service.js';

/**
 * GET /documents/offline-estimate (#287): the size of what a reader could keep offline. It counts only the
 * documents the caller may read (same visibility as GET /documents), measures the real file in storage, and
 * is closed to roles without offline:select.
 */
describe('Offline estimate (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let tokens: TokenService;
  let storage: StorageService;
  const stamp = Date.now();
  const schools = { A: '', B: '' };
  const spaces = { A1: '', A2: '', B: '' };
  const ids: Record<string, string> = {};
  const roles: Record<string, string> = {};
  const docs: Record<string, string> = {};
  const storageKeys: string[] = [];
  let classA = '';

  const SIZES = { SchoolWide: 1234, ClassOnly: 4321, StaffOnly: 777, Replaced: 555 };

  const http = () => request(app.getHttpServer());
  const bearer = async (id: string) => `Bearer ${(await tokens.issueAccessToken(id)).accessToken}`;
  const estimate = async (as: string, query: Record<string, string> = {}) =>
    http().get('/documents/offline-estimate').query(query).set('Authorization', await bearer(as));
  /** Asserts the HTTP status (with the body in the failure message) and returns the response. */
  const check = <T extends { status: number; body: unknown }>(res: T, status: number): T => {
    expect({ status: res.status, body: res.body }).toMatchObject({ status });
    return res;
  };
  const totalFor = (body: { spaces: { spaceId: string }[] }, space: string) =>
    body.spaces.find((s) => s.spaceId === space);

  /** A document with an available version whose file really exists in storage (`bytes` long), unless `missing`. */
  async function document(
    key: string,
    space: keyof typeof spaces,
    o: { bytes?: number; missing?: boolean; rules?: Record<string, string>[]; previous?: boolean; status?: 'available' | 'ocr' } = {},
  ) {
    const school = space === 'B' ? schools.B : schools.A;
    const doc = await prisma.document.create({ data: { spaceId: spaces[space], title: `OffEst${stamp} ${key}` } });
    const put = async (versionNo: number, bytes: number) => {
      const storageKey = `e2e-offline-${stamp}/${doc.id}-${versionNo}`;
      if (!o.missing) {
        await storage.save(storageKey, Buffer.alloc(bytes, 1));
        storageKeys.push(storageKey);
      }
      return storageKey;
    };
    if (o.previous) {
      await prisma.documentVersion.create({
        data: { documentId: doc.id, versionNo: 1, storageKey: await put(1, 10), mimeType: 'application/pdf', checksum: 'c1', status: 'available' },
      });
    }
    const version = await prisma.documentVersion.create({
      data: {
        documentId: doc.id,
        versionNo: o.previous ? 2 : 1,
        storageKey: await put(o.previous ? 2 : 1, o.bytes ?? 100),
        mimeType: 'application/pdf',
        checksum: 'c',
        status: o.status ?? 'available',
      },
    });
    await prisma.document.update({ where: { id: doc.id }, data: { currentVersionId: version.id } });
    for (const rule of o.rules ?? []) {
      await prisma.documentAccess.create({ data: { documentId: doc.id, schoolId: school, targetType: 'school', ...rule } });
    }
    docs[key] = doc.id;
  }

  async function user(key: string, school: keyof typeof schools, roleName: string) {
    const created = await prisma.user.create({
      data: { email: `e2e-offest-${key.toLowerCase()}-${stamp}@school.edu`, fullName: key, status: 'ACTIVE' },
    });
    await prisma.userAssignment.create({ data: { userId: created.id, schoolId: schools[school], roleId: roles[roleName] } });
    ids[key] = created.id;
  }

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
    await app.init();
    prisma = app.get(PrismaService);
    tokens = app.get(TokenService);
    storage = app.get<StorageService>(STORAGE_SERVICE);

    for (const role of await prisma.role.findMany()) roles[role.name] = role.id;
    schools.A = (await prisma.school.create({ data: { name: `Test E2E OffEst School A ${stamp}` } })).id;
    schools.B = (await prisma.school.create({ data: { name: `Test E2E OffEst School B ${stamp}` } })).id;
    spaces.A1 = (await prisma.space.create({ data: { schoolId: schools.A, name: `OffEst${stamp} A1` } })).id;
    spaces.A2 = (await prisma.space.create({ data: { schoolId: schools.A, name: `OffEst${stamp} A2` } })).id;
    spaces.B = (await prisma.space.create({ data: { schoolId: schools.B, name: `OffEst${stamp} B` } })).id;
    classA = (await prisma.group.create({ data: { schoolId: schools.A, name: `OffEst${stamp} 6e A`, type: 'class' } })).id;

    await user('StudentA', 'A', 'STUDENT');
    await user('OtherStudentA', 'A', 'STUDENT');
    await user('StaffA', 'A', 'STAFF');
    await user('ParentA', 'A', 'PARENT_GUEST');
    await user('AdminA', 'A', 'SCHOOL_ADMIN');
    await prisma.groupMember.create({ data: { groupId: classA, userId: ids.StudentA } });

    const school = { targetId: schools.A };
    const toClass = { targetType: 'class', targetId: classA, groupId: classA };
    const toStaff = { targetType: 'role', targetId: roles.STAFF, roleId: roles.STAFF };

    await document('SchoolWide', 'A1', { bytes: SIZES.SchoolWide, rules: [school] });
    await document('ClassOnly', 'A1', { bytes: SIZES.ClassOnly, rules: [toClass] });
    await document('StaffOnly', 'A2', { bytes: SIZES.StaffOnly, rules: [toStaff] });
    // v2 is still processing: readers keep the available v1 (10 bytes), but nobody downloads v2.
    await document('Replaced', 'A2', { bytes: SIZES.Replaced, rules: [school], previous: true, status: 'ocr' });
    await document('Draft', 'A1', { bytes: 9000 });
    await document('Processing', 'A1', { bytes: 9000, rules: [school], status: 'ocr' });
    await document('NoFile', 'A1', { missing: true, rules: [school] });
    await document('OtherSchool', 'B', { bytes: 9000, rules: [{ targetId: schools.B }] });
    await document('Deleted', 'A1', { bytes: 9000, rules: [school] });
    await prisma.document.update({ where: { id: docs.Deleted }, data: { deletedAt: new Date() } });
  });

  afterAll(async () => {
    for (const key of storageKeys) await storage.delete(key).catch(() => undefined);
    await prisma.user.deleteMany({ where: { email: { contains: `-${stamp}@school.edu` } } });
    await prisma.school.deleteMany({ where: { name: { contains: 'Test E2E OffEst School' } } });
    await app.close();
  });

  it('rejects a call without a token', async () => {
    await http().get('/documents/offline-estimate').expect(401);
  });

  it('is closed to a role without offline:select (parent/guest)', async () => {
    check(await estimate(ids.ParentA), 403);
  });

  it('rejects an invalid spaceId', async () => {
    check(await estimate(ids.StudentA, { spaceId: 'nope' }), 400);
  });

  it('student A counts only what they can read, with the real size of each file', async () => {
    const res = check(await estimate(ids.StudentA), 200);
    // A1: SchoolWide + ClassOnly + NoFile (unknown size). A2: Replaced (v1, 10 bytes), not StaffOnly.
    expect(totalFor(res.body, spaces.A1)).toMatchObject({
      documentCount: 3,
      totalBytes: SIZES.SchoolWide + SIZES.ClassOnly,
      unknownSizeCount: 1,
    });
    expect(totalFor(res.body, spaces.A2)).toMatchObject({ documentCount: 1, totalBytes: 10, unknownSizeCount: 0 });
    // Every test document is a PDF, so the viewable numbers match.
    expect(totalFor(res.body, spaces.A1)).toMatchObject({ viewableCount: 3, viewableBytes: SIZES.SchoolWide + SIZES.ClassOnly, viewableUnknownSizeCount: 1 });
    expect(totalFor(res.body, spaces.B)).toBeUndefined();
    expect(res.body.truncated).toBe(false);
    expect(res.body.documents).toEqual([]);
  });

  it('another student outside the class gets a smaller total for the same space', async () => {
    const res = check(await estimate(ids.OtherStudentA), 200);
    expect(totalFor(res.body, spaces.A1)).toMatchObject({ documentCount: 2, totalBytes: SIZES.SchoolWide, unknownSizeCount: 1 });
  });

  it('staff sees the staff-only document in their total', async () => {
    const res = check(await estimate(ids.StaffA), 200);
    expect(totalFor(res.body, spaces.A2)).toMatchObject({ documentCount: 2, totalBytes: SIZES.StaffOnly + 10 });
  });

  it('with spaceId, lists that space documents with the version to download and its size', async () => {
    const res = check(await estimate(ids.StudentA, { spaceId: spaces.A1 }), 200);
    const byTitle = Object.fromEntries(res.body.documents.map((d: { title: string }) => [d.title.replace(`OffEst${stamp} `, ''), d]));
    expect(Object.keys(byTitle).sort()).toEqual(['ClassOnly', 'NoFile', 'SchoolWide']);
    expect(byTitle.SchoolWide).toMatchObject({ spaceId: spaces.A1, versionNo: 1, mimeType: 'application/pdf', sizeBytes: SIZES.SchoolWide });
    expect(byTitle.ClassOnly.sizeBytes).toBe(SIZES.ClassOnly);
    expect(byTitle.NoFile.sizeBytes).toBeNull();
    const version = await prisma.documentVersion.findFirstOrThrow({ where: { documentId: docs.SchoolWide } });
    expect(byTitle.SchoolWide.versionId).toBe(version.id);
  });

  it('a document with a version still in processing offers its previous available version', async () => {
    const res = check(await estimate(ids.StudentA, { spaceId: spaces.A2 }), 200);
    expect(res.body.documents).toHaveLength(1);
    expect(res.body.documents[0]).toMatchObject({ versionNo: 1, sizeBytes: 10 });
  });

  it('a school admin gets the available documents of their school only', async () => {
    const res = check(await estimate(ids.AdminA), 200);
    expect(totalFor(res.body, spaces.B)).toBeUndefined();
    expect(totalFor(res.body, spaces.A1)).toMatchObject({ documentCount: 4 });
  });
});
