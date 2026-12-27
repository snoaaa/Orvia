import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { AppModule } from '../src/app.module.js';
import { TokenService } from '../src/auth/services/token.service.js';
import { PrismaService } from '../src/database/prisma.service.js';
import { LocalDiskStorageService } from '../src/storage/services/local-disk-storage.service.js';
import { STORAGE_SERVICE } from '../src/storage/storage.constants.js';
import type { StorageService } from '../src/storage/storage.service.js';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);
const JPEG_SAMPLE = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);

describe('Self-service User Profile & Folder Avatar Storage (e2e) (#393)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let tokens: TokenService;
  let storage: StorageService;

  const stamp = Date.now();
  const tag = `e2e-profile-${stamp}`;
  const createdKeys: string[] = [];

  let schoolAId = '';
  let schoolBId = '';
  let groupAId = '';
  let spaceAId = '';

  let platformAdminId = '';
  let schoolAdminId = '';
  let docStaffMultiId = '';
  let suspendedId = '';

  const http = () => request(app.getHttpServer());
  const bearer = async (userId: string) =>
    `Bearer ${(await tokens.issueAccessToken(userId)).accessToken}`;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }),
    );
    await app.init();

    prisma = app.get(PrismaService);
    tokens = app.get(TokenService);
    storage = app.get(STORAGE_SERVICE);

    const [schoolAdminRole, cmRole] = await Promise.all([
      prisma.role.findUniqueOrThrow({ where: { name: 'SCHOOL_ADMIN' } }),
      prisma.role.findUniqueOrThrow({ where: { name: 'CONTENT_MANAGER' } }),
    ]);

    const schoolA = await prisma.school.create({
      data: {
        name: `${tag}-school-a`,
        allowedDomains: `${tag}-a.edu`,
        domains: { create: [{ domain: `${tag}-a.edu` }] },
      },
    });
    const schoolB = await prisma.school.create({
      data: {
        name: `${tag}-school-b`,
        allowedDomains: `${tag}-b.edu`,
        domains: { create: [{ domain: `${tag}-b.edu` }] },
      },
    });
    schoolAId = schoolA.id;
    schoolBId = schoolB.id;

    const groupA = await prisma.group.create({
      data: { schoolId: schoolAId, name: `${tag}-dept`, type: 'department' },
    });
    groupAId = groupA.id;

    const spaceA = await prisma.space.create({
      data: { schoolId: schoolAId, name: `${tag}-space`, language: 'en' },
    });
    spaceAId = spaceA.id;

    await prisma.document.create({
      data: { spaceId: spaceAId, title: `${tag}-doc` },
    });

    const platformAdmin = await prisma.user.findUniqueOrThrow({
      where: { email: process.env.PLATFORM_ADMIN_EMAIL || 'admin@wamdp.platform' },
    });
    platformAdminId = platformAdmin.id;

    const schoolAdmin = await prisma.user.create({
      data: {
        email: `${tag}-sa@school.edu`,
        fullName: 'School Admin E2E',
        authProvider: 'local',
        status: 'ACTIVE',
      },
    });
    schoolAdminId = schoolAdmin.id;
    await prisma.userAssignment.create({
      data: { userId: schoolAdminId, schoolId: schoolAId, roleId: schoolAdminRole.id },
    });

    const docStaff = await prisma.user.create({
      data: {
        email: `${tag}-cm@school.edu`,
        fullName: 'Content Staff E2E',
        authProvider: 'google',
        googleSub: `google-${tag}-cm`,
        status: 'ACTIVE',
      },
    });
    docStaffMultiId = docStaff.id;
    await prisma.userAssignment.createMany({
      data: [
        { userId: docStaffMultiId, schoolId: schoolAId, roleId: cmRole.id },
        { userId: docStaffMultiId, schoolId: schoolBId, roleId: cmRole.id },
      ],
    });
    await prisma.groupMember.create({
      data: { groupId: groupAId, userId: docStaffMultiId },
    });

    const suspended = await prisma.user.create({
      data: {
        email: `${tag}-suspended@school.edu`,
        fullName: 'Suspended User',
        status: 'SUSPENDED',
      },
    });
    suspendedId = suspended.id;
  });

  afterAll(async () => {
    for (const key of createdKeys) {
      await storage.delete(key).catch(() => undefined);
    }
    await prisma.user.deleteMany({ where: { email: { startsWith: `${tag}-` } } });
    await prisma.school.deleteMany({ where: { id: { in: [schoolAId, schoolBId] } } });
    await app.close();
  });

  it('rejects unauthenticated and suspended callers', async () => {
    await http().get('/profile').expect(401);
    await http().get('/profile').set('Authorization', await bearer(suspendedId)).expect(403);
  });

  it('returns Platform Admin specific profile summary', async () => {
    const res = await http()
      .get('/profile')
      .set('Authorization', await bearer(platformAdminId))
      .expect(200);

    expect(res.body).toMatchObject({
      id: platformAdminId,
      portalUserType: 'platform_admin',
      portalUserTypeLabel: 'Platform Administrator',
      isPlatformAdmin: true,
    });
    expect(res.body.platformSummary).toMatchObject({
      schoolsTotal: expect.any(Number),
      usersTotal: expect.any(Number),
      spacesTotal: expect.any(Number),
      documentsTotal: expect.any(Number),
      rolesTotal: expect.any(Number),
    });
    expect(Array.isArray(res.body.platformSummary.governedSchools)).toBe(true);
    expect(res.body.schoolAdminSummary).toBeUndefined();
    expect(res.body.documentManagerSummary).toBeUndefined();
  });

  it('returns School Admin specific profile scoped to their assigned school', async () => {
    const res = await http()
      .get('/profile')
      .set('Authorization', await bearer(schoolAdminId))
      .expect(200);

    expect(res.body).toMatchObject({
      id: schoolAdminId,
      portalUserType: 'school_admin',
      portalUserTypeLabel: 'School Administrator',
      isPlatformAdmin: false,
    });
    expect(res.body.schoolAdminSummary.schools).toHaveLength(1);
    expect(res.body.schoolAdminSummary.schools[0]).toMatchObject({
      schoolId: schoolAId,
      schoolName: `${tag}-school-a`,
      allowedDomains: [`${tag}-a.edu`],
      groupsCount: 1,
      spacesCount: 1,
      documentsCount: 1,
    });
    expect(res.body.platformSummary).toBeUndefined();
  });

  it('returns Document-Management Staff specific profile even without users:read', async () => {
    const res = await http()
      .get('/profile')
      .set('Authorization', await bearer(docStaffMultiId))
      .expect(200);

    expect(res.body).toMatchObject({
      id: docStaffMultiId,
      authProvider: 'google',
      googleLinked: true,
      portalUserType: 'document_staff',
      portalUserTypeLabel: 'Staff (Document Management)',
      isPlatformAdmin: false,
    });
    expect(res.body.documentManagerSummary).toMatchObject({
      multiSchool: true,
      totals: { spacesCount: 1, documentsCount: 1 },
    });
    expect(res.body.documentManagerSummary.managedSpaces).toEqual([
      expect.objectContaining({
        spaceId: spaceAId,
        spaceName: `${tag}-space`,
        schoolId: schoolAId,
        schoolName: `${tag}-school-a`,
        documentsCount: 1,
      }),
    ]);
    expect(res.body.documentManagerSummary.schools.map((s: { schoolId: string }) => s.schoolId)).toEqual(
      [schoolAId, schoolBId],
    );
    expect(res.body.groups).toEqual([
      expect.objectContaining({ groupId: groupAId, groupName: `${tag}-dept` }),
    ]);
  });

  it('lets a user update fullName with audit trail and rejects unknown/invalid fields', async () => {
    const auth = await bearer(docStaffMultiId);
    await http().patch('/profile').set('Authorization', auth).send({ fullName: 'A' }).expect(400);
    await http()
      .patch('/profile')
      .set('Authorization', auth)
      .send({ fullName: 'Valid Name', email: 'hack@evil.com' })
      .expect(400);

    const updated = await http()
      .patch('/profile')
      .set('Authorization', auth)
      .send({ fullName: 'Updated Content Manager' })
      .expect(200);

    expect(updated.body.fullName).toBe('Updated Content Manager');

    const meRes = await http().get('/auth/me').set('Authorization', auth).expect(200);
    expect(meRes.body.fullName).toBe('Updated Content Manager');

    const auditRows = await prisma.auditEvent.findMany({
      where: { entityType: 'user', entityId: docStaffMultiId, action: 'user_updated' },
    });
    expect(auditRows.length).toBeGreaterThanOrEqual(1);
    expect(auditRows.at(-1)?.details).toMatchObject({
      changes: { fullName: { before: 'Content Staff E2E', after: 'Updated Content Manager' } },
    });
  });

  it('stores profile picture in the avatars folder (not DB BLOB), replaces old file, and deletes cleanly', async () => {
    const auth = await bearer(schoolAdminId);

    // Initially no avatar
    await http().get('/profile/avatar').set('Authorization', auth).expect(404);

    // Reject spoofed SVG
    await http()
      .post('/profile/avatar')
      .set('Authorization', auth)
      .attach('file', Buffer.from('<svg onload="alert(1)"></svg>'), 'evil.svg')
      .expect(400);

    // Upload PNG
    const firstUpload = await http()
      .post('/profile/avatar')
      .set('Authorization', auth)
      .attach('file', PNG_1X1, 'avatar.png')
      .expect(201);

    expect(firstUpload.body.avatarUrl).toMatch(/^\/profile\/avatar\?v=/);

    const userAfterFirst = await prisma.user.findUniqueOrThrow({ where: { id: schoolAdminId } });
    const firstKey = userAfterFirst.avatarKey!;
    expect(firstKey).toMatch(new RegExp(`^avatars/${schoolAdminId}/[0-9a-f-]+\\.png$`));
    createdKeys.push(firstKey);

    // Confirm file actually lives in folder on disk when LocalDiskStorageService is active
    if (storage instanceof LocalDiskStorageService) {
      const diskPath = storage.resolvePath(firstKey);
      expect(diskPath).toContain(path.join('avatars', schoolAdminId));
      const diskBytes = await fsPromises.readFile(diskPath);
      expect(diskBytes.equals(PNG_1X1)).toBe(true);
    }

    // Stream back via GET /profile/avatar and GET /auth/me
    const me = await http().get('/auth/me').set('Authorization', auth).expect(200);
    expect(me.body.avatarUrl).toBe(firstUpload.body.avatarUrl);

    const fetched = await http().get('/profile/avatar').set('Authorization', auth).expect(200);
    expect(fetched.headers['content-type']).toContain('image/png');
    expect(Buffer.from(fetched.body).equals(PNG_1X1)).toBe(true);

    // Replace with JPEG -> old PNG file must be deleted from folder
    const secondUpload = await http()
      .post('/profile/avatar')
      .set('Authorization', auth)
      .attach('file', JPEG_SAMPLE, 'avatar.jpg')
      .expect(201);

    expect(secondUpload.body.avatarUrl).not.toBe(firstUpload.body.avatarUrl);
    const userAfterSecond = await prisma.user.findUniqueOrThrow({ where: { id: schoolAdminId } });
    const secondKey = userAfterSecond.avatarKey!;
    createdKeys.push(secondKey);
    expect(secondKey).toMatch(/\.jpg$/);
    expect(await storage.exists(firstKey)).toBe(false);
    expect(await storage.exists(secondKey)).toBe(true);

    // Admin endpoint GET /users/:id/avatar enforces school scope
    await http()
      .get(`/users/${schoolAdminId}/avatar`)
      .set('Authorization', await bearer(platformAdminId))
      .expect(200);
    await http()
      .get(`/users/${schoolAdminId}/avatar`)
      .set('Authorization', await bearer(docStaffMultiId))
      .expect(403);

    // Delete avatar -> folder file removed, DB key cleared, GET returns 404
    const deleted = await http().delete('/profile/avatar').set('Authorization', auth).expect(200);
    expect(deleted.body.avatarUrl).toBeNull();
    expect(await storage.exists(secondKey)).toBe(false);
    await http().get('/profile/avatar').set('Authorization', auth).expect(404);
  });
});
