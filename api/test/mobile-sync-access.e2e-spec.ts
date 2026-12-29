import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { TokenService } from '../src/auth/services/token.service.js';
import { PrismaService } from '../src/database/prisma.service.js';
import { Phone } from './helpers/sync-phone.js';

/**
 * A role, assignment, group or access rule change reaches the phone at its next sync (#285, Section 4.7). Every
 * change is made through its real route, by an administrator.
 */
describe('GET /mobile-sync/changes after an access change (e2e) (#285)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let tokens: TokenService;

  const stamp = Date.now();
  const tag = `E2E285${stamp}`;
  const customRole = `R285_${stamp}`;
  const roles: Record<string, string> = {};
  const userIds: string[] = [];
  let adminId = '';
  let schoolId = '';
  let otherSchoolId = '';
  // Made again for each test.
  let userId = '';
  let assignmentId = '';
  let groupId = '';
  let docs: Record<'everyone' | 'staff' | 'group' | 'person', string> = {} as never;
  let phone: Phone;

  const as = async (id: string, method: 'get' | 'post' | 'put' | 'patch' | 'delete', path: string, body?: object) =>
    request(app.getHttpServer())
      [method](path)
      .set('Authorization', `Bearer ${(await tokens.issueAccessToken(id)).accessToken}`)
      .send(body);
  const admin = async (method: 'post' | 'put' | 'patch' | 'delete', path: string, body?: object) => {
    const res = await as(adminId, method, path, body);
    expect({ path, status: res.status, body: res.status < 300 ? undefined : res.body }).toMatchObject({ status: expect.toSatisfy((s: number) => s < 300) });
    return res.body;
  };

  /** The documents on the phone, by name. */
  const held = () => (Object.keys(docs) as (keyof typeof docs)[]).filter((name) => phone.data.has(`document:${docs[name]}`)).sort();
  const spacesHeld = () => [...phone.data.keys()].filter((key) => key.startsWith('space:')).length;

  /** A space per document, so that losing a document also loses its space. */
  const document = async (name: string, rule: { targetType: string; targetId: string; roleId?: string; groupId?: string; userId?: string }) => {
    const { id: spaceId } = await prisma.space.create({ data: { schoolId, name: `${tag} ${name}` } });
    const { id } = await prisma.document.create({ data: { spaceId, title: `${tag} ${name}` } });
    const version = await prisma.documentVersion.create({
      data: { documentId: id, storageKey: `${tag}/${id}`, mimeType: 'application/pdf', checksum: id, status: 'available' },
    });
    await prisma.document.update({ where: { id }, data: { currentVersionId: version.id } });
    await prisma.documentAccess.create({ data: { documentId: id, schoolId, ...rule } });
    return id;
  };

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
    await app.init();
    prisma = app.get(PrismaService);
    tokens = app.get(TokenService);

    for (const role of await prisma.role.findMany()) roles[role.name] = role.id;
    adminId = (
      await prisma.user.findUniqueOrThrow({ where: { email: process.env.PLATFORM_ADMIN_EMAIL || 'admin@wamdp.platform' } })
    ).id;
    schoolId = (await prisma.school.create({ data: { name: `${tag} School` } })).id;
    otherSchoolId = (await prisma.school.create({ data: { name: `${tag} Other school` } })).id;
  });

  // A student of the group, whose phone is up to date.
  beforeEach(async () => {
    await prisma.space.deleteMany({ where: { schoolId } });
    await prisma.group.deleteMany({ where: { schoolId } });
    groupId = (await prisma.group.create({ data: { schoolId, name: `${tag} group`, type: 'class' } })).id;
    const user = await prisma.user.create({
      data: {
        email: `${tag}-${userIds.length}@school.edu`.toLowerCase(),
        fullName: 'Student',
        status: 'ACTIVE',
        assignments: { create: { schoolId, roleId: roles.STUDENT, groupId } },
        groupMemberships: { create: { groupId } },
      },
      include: { assignments: true },
    });
    userId = user.id;
    userIds.push(userId);
    assignmentId = user.assignments[0].id;
    docs = {
      everyone: await document('everyone', { targetType: 'school', targetId: schoolId }),
      staff: await document('staff', { targetType: 'role', targetId: roles.STAFF, roleId: roles.STAFF }),
      group: await document('group', { targetType: 'class', targetId: groupId, groupId }),
      person: await document('person', { targetType: 'user', targetId: userId, userId }),
    };
    phone = new Phone((query) => as(userId, 'get', `/mobile-sync/changes?${new URLSearchParams(query as Record<string, string>)}`));
    await phone.sync();
    expect(held()).toEqual(['everyone', 'group', 'person']);
    expect(phone.access).toMatchObject({ roles: ['STUDENT'], schools: [{ id: schoolId, name: `${tag} School` }] });
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.school.deleteMany({ where: { id: { in: [schoolId, otherSchoolId] } } });
    await prisma.role.deleteMany({ where: { name: customRole } });
    await app.close();
  });

  it('role of the assignment changed: loses and gains, with the new permissions', async () => {
    await admin('patch', `/assignments/${assignmentId}`, { role: 'STAFF' });
    await phone.sync();
    expect(held()).toEqual(['everyone', 'group', 'person', 'staff']);
    expect(phone.access).toMatchObject({ roles: ['STAFF'], permissions: expect.arrayContaining(['devices:manage']) });

    await admin('patch', `/assignments/${assignmentId}`, { role: 'STUDENT' });
    expect(await phone.sync()).toContain(`document:${docs.staff}:delete`);
    expect(held()).toEqual(['everyone', 'group', 'person']);
    expect(spacesHeld()).toBe(3);
  });

  it('role without the right to sync: everything is removed, and comes back with the right', async () => {
    const { spaceId } = await prisma.document.findUniqueOrThrow({ where: { id: docs.everyone } });
    const { id: chatId } = await prisma.conversation.create({ data: { userId, spaceId, title: 'chat' } });
    expect(await phone.sync()).toEqual([`conversation:${chatId}:upsert`]);
    await admin('patch', `/assignments/${assignmentId}`, { role: 'PARENT_GUEST' });
    await phone.sync();
    expect(phone.data.size).toBe(0);
    expect(phone.access).toMatchObject({ roles: ['PARENT_GUEST'] });
    expect(phone.access!.permissions).not.toContain('sync:execute');
    expect(await phone.sync()).toEqual([]);

    await admin('patch', `/assignments/${assignmentId}`, { role: 'STUDENT' });
    await phone.sync();
    expect(held()).toEqual(['everyone', 'group', 'person']);
    expect(phone.data.has(`conversation:${chatId}`)).toBe(true);
  });

  it('assignment removed: nothing of the school is left, then assigned again', async () => {
    await admin('delete', `/assignments/${assignmentId}`);
    await phone.sync();
    expect(phone.data.size).toBe(0);
    expect(phone.access).toEqual({ roles: [], permissions: [], schools: [] });

    await admin('post', '/assignments', { userId, schoolId, role: 'STUDENT' });
    await phone.sync();
    expect(held()).toEqual(['everyone', 'person']);
  });

  it('assignment added in another school: receives its documents too', async () => {
    const { id: spaceId } = await prisma.space.create({ data: { schoolId: otherSchoolId, name: `${tag} other` } });
    const { id } = await prisma.document.create({ data: { spaceId, title: `${tag} other` } });
    await prisma.documentVersion.create({
      data: { documentId: id, storageKey: id, mimeType: 'application/pdf', checksum: id, status: 'available' },
    });
    await prisma.documentAccess.create({
      data: { documentId: id, schoolId: otherSchoolId, targetType: 'school', targetId: otherSchoolId },
    });
    expect(await phone.sync()).toEqual([]);
    await admin('post', '/assignments', { userId, schoolId: otherSchoolId, role: 'STUDENT' });
    expect(await phone.sync()).toEqual([`space:${spaceId}:upsert`, `document:${id}:upsert`]);
    expect(phone.access!.schools).toHaveLength(2);
  });

  it('permissions of the role changed: loses what the role no longer allows', async () => {
    const role = await admin('post', '/roles', {
      name: customRole,
      scope: 'school',
      permissions: ['spaces:read', 'documents:read', 'sync:execute'],
    });
    await admin('patch', `/assignments/${assignmentId}`, { role: customRole });
    await phone.sync();
    expect(held()).toEqual(['everyone', 'group', 'person']);

    await admin('patch', `/roles/${role.id}`, { permissions: ['spaces:read', 'sync:execute'] });
    await phone.sync();
    expect(held()).toEqual([]);
    expect(phone.access!.permissions).toEqual(['spaces:read', 'sync:execute']);

    await admin('patch', `/roles/${role.id}`, { permissions: ['spaces:read', 'documents:read', 'sync:execute'] });
    await phone.sync();
    expect(held()).toEqual(['everyone', 'group', 'person']);
  });

  it('removed from a group, then added back', async () => {
    await admin('delete', `/groups/${groupId}/members/${userId}`);
    expect((await phone.sync()).every((change) => change.endsWith(':delete'))).toBe(true);
    expect(held()).toEqual(['everyone', 'person']);

    await admin('post', `/groups/${groupId}/members`, { userIds: [userId] });
    await phone.sync();
    expect(held()).toEqual(['everyone', 'group', 'person']);
  });

  it('group deleted', async () => {
    await admin('delete', `/groups/${groupId}`);
    await phone.sync();
    expect(held()).toEqual(['everyone', 'person']);
  });

  it('access rules of a document changed', async () => {
    await admin('put', `/documents/${docs.everyone}/access`, { rules: [{ type: 'role', id: roles.STAFF }] });
    await admin('post', `/documents/${docs.staff}/access`, { rules: [{ type: 'user', id: userId }] });
    await phone.sync();
    expect(held()).toEqual(['group', 'person', 'staff']);

    const [rule] = await prisma.documentAccess.findMany({ where: { documentId: docs.person } });
    await admin('delete', `/documents/${docs.person}/access/${rule.id}`);
    await phone.sync();
    expect(held()).toEqual(['group', 'staff']);
  });

  it('a lost document leaves the offline choices, whatever the cause', async () => {
    const { id: deviceId } = await prisma.device.create({ data: { userId, platform: 'android' } });
    const { spaceId } = await prisma.document.findUniqueOrThrow({ where: { id: docs.group } });
    await prisma.offlineSelection.createMany({
      data: [{ deviceId, documentId: docs.group }, { deviceId, spaceId }, { deviceId, documentId: docs.person }],
    });
    await admin('delete', `/groups/${groupId}/members/${userId}`);
    await phone.sync();
    const left = await prisma.offlineSelection.findMany({ where: { deviceId }, select: { documentId: true, spaceId: true } });
    expect(left).toEqual([{ documentId: docs.person, spaceId: null }]);
  });

  it('sends the access once, then only when it changes', async () => {
    await phone.sync();
    expect(phone.accessCount).toBe(1);
    await admin('patch', `/assignments/${assignmentId}`, { groupId: null });
    await phone.sync();
    expect(phone.accessCount).toBe(1);
    await admin('patch', `/assignments/${assignmentId}`, { role: 'STAFF' });
    await phone.sync();
    expect(phone.accessCount).toBe(2);
  });

  it('refuses a suspended account', async () => {
    await admin('patch', `/users/${userId}/suspend`);
    expect((await as(userId, 'get', '/mobile-sync/changes')).status).toBe(403);
  });
});
