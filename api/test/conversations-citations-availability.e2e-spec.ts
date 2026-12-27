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
 * Citation availability & download enforcement (#127):
 * - A citation's `available` flag is resolved per reader and tracks live document deletion,
 *   version availability, and current publication/access rules across conversation detail,
 *   message list, message status, saved answers, and monitoring.
 * - Deleting or withdrawing a cited document preserves the answer text, markers, and
 *   citation metadata while flipping `available` to `false`, and blocks file downloads
 *   (404 for deleted documents, 403 for unpublished/non-available versions).
 */
describe('Citation availability & download blocking (e2e) (#127)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let tokens: TokenService;
  let storage: StorageService;

  const stamp = Date.now();
  const storageKeys: string[] = [];
  const roleMap: Record<string, string> = {};
  const userIds: string[] = [];

  let schoolId = '';
  let spaceId = '';
  let auditorRoleId = '';

  let studentId = '';
  let staffId = '';
  let schoolAdminId = '';
  let auditorId = '';

  let docVisibleId = '';
  let docVisibleV1Id = '';
  let docVisibleV2Id = '';
  let docSecondaryId = '';
  let docSecondaryV1Id = '';

  let conversationId = '';
  let answerMessageId = '';

  const http = () => request(app.getHttpServer());
  const bearer = async (id: string) => `Bearer ${(await tokens.issueAccessToken(id)).accessToken}`;
  const check = <T extends { status: number; body: unknown }>(res: T, status: number): T => {
    expect({ status: res.status, body: res.body }).toMatchObject({ status });
    return res;
  };

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
    await app.init();

    prisma = app.get(PrismaService);
    tokens = app.get(TokenService);
    storage = app.get(STORAGE_SERVICE);

    for (const r of await prisma.role.findMany()) roleMap[r.name] = r.id;

    const school = await prisma.school.create({ data: { name: `E2E Citation Avail School ${stamp}` } });
    schoolId = school.id;
    spaceId = (await prisma.space.create({ data: { schoolId, name: `Space ${stamp}` } })).id;

    const metricsPerm = await prisma.permission.findUniqueOrThrow({ where: { code: 'metrics:view' } });
    const auditorRole = await prisma.role.create({ data: { name: `E2E_AUDITOR_${stamp}`, scope: 'school' } });
    auditorRoleId = auditorRole.id;
    await prisma.rolePermission.create({ data: { roleId: auditorRoleId, permissionId: metricsPerm.id } });

    const createUser = async (key: string, roleId: string) => {
      const u = await prisma.user.create({
        data: { email: `e2e-cit-${key}-${stamp}@school.edu`, fullName: key, status: 'ACTIVE' },
      });
      await prisma.userAssignment.create({ data: { userId: u.id, schoolId, roleId } });
      userIds.push(u.id);
      return u.id;
    };

    studentId = await createUser('student', roleMap.STUDENT);
    staffId = await createUser('staff', roleMap.STAFF);
    schoolAdminId = await createUser('admin', roleMap.SCHOOL_ADMIN);
    auditorId = await createUser('auditor', auditorRoleId);

    const keyV1 = `spaces/${spaceId}/docs/cit-v1-${stamp}.pdf`;
    const keyV2 = `spaces/${spaceId}/docs/cit-v2-${stamp}.pdf`;
    const keySec = `spaces/${spaceId}/docs/cit-sec-${stamp}.pdf`;
    storageKeys.push(keyV1, keyV2, keySec);
    await storage.save(keyV1, Buffer.from('%PDF-1.4 v1 payload'));
    await storage.save(keyV2, Buffer.from('%PDF-1.4 v2 payload'));
    await storage.save(keySec, Buffer.from('%PDF-1.4 secondary payload'));

    const doc1 = await prisma.document.create({ data: { spaceId, title: `Syllabus ${stamp}` } });
    docVisibleId = doc1.id;
    const v1 = await prisma.documentVersion.create({
      data: {
        documentId: docVisibleId,
        versionNo: 1,
        storageKey: keyV1,
        mimeType: 'application/pdf',
        checksum: `chk-v1-${stamp}`,
        status: 'available',
      },
    });
    docVisibleV1Id = v1.id;
    const v2 = await prisma.documentVersion.create({
      data: {
        documentId: docVisibleId,
        versionNo: 2,
        storageKey: keyV2,
        mimeType: 'application/pdf',
        checksum: `chk-v2-${stamp}`,
        status: 'available',
      },
    });
    docVisibleV2Id = v2.id;
    await prisma.document.update({ where: { id: docVisibleId }, data: { currentVersionId: docVisibleV2Id } });
    await prisma.documentAccess.create({
      data: { documentId: docVisibleId, schoolId, targetType: 'school', targetId: schoolId },
    });

    const doc2 = await prisma.document.create({ data: { spaceId, title: `Lab Manual ${stamp}` } });
    docSecondaryId = doc2.id;
    const secV1 = await prisma.documentVersion.create({
      data: {
        documentId: docSecondaryId,
        versionNo: 1,
        storageKey: keySec,
        mimeType: 'application/pdf',
        checksum: `chk-sec-${stamp}`,
        status: 'available',
      },
    });
    docSecondaryV1Id = secV1.id;
    await prisma.document.update({ where: { id: docSecondaryId }, data: { currentVersionId: docSecondaryV1Id } });
    await prisma.documentAccess.create({
      data: { documentId: docSecondaryId, schoolId, targetType: 'school', targetId: schoolId },
    });

    const conv = await prisma.conversation.create({
      data: { userId: studentId, spaceId, title: 'Exam Prep' },
    });
    conversationId = conv.id;

    const qMsg = await prisma.message.create({
      data: {
        conversationId,
        role: 'user',
        content: 'What are the exam rules?',
        status: 'done',
      },
    });
    const aMsg = await prisma.message.create({
      data: {
        conversationId,
        role: 'assistant',
        content: 'Read the syllabus [1] and bring your lab manual [2].',
        modelUsed: 'mock-rag-v1',
        status: 'done',
        notEnoughEvidence: false,
      },
    });
    answerMessageId = aMsg.id;

    await prisma.messageReference.createMany({
      data: [
        {
          messageId: answerMessageId,
          marker: 1,
          documentVersionId: docVisibleV1Id,
          pageOrImageId: 'page_1',
          excerpt: 'Syllabus excerpt v1',
        },
        {
          messageId: answerMessageId,
          marker: 2,
          documentVersionId: docSecondaryV1Id,
          pageOrImageId: 'page_2',
          excerpt: 'Lab manual excerpt v1',
        },
      ],
    });

    await prisma.answerReport.create({
      data: {
        messageId: answerMessageId,
        userId: studentId,
        reason: 'other',
        feedback: 'Check source availability',
      },
    });

    await prisma.savedAnswer.create({
      data: { userId: studentId, messageId: answerMessageId },
    });

    expect(qMsg.id).toBeTruthy();
  });

  afterAll(async () => {
    for (const key of storageKeys) {
      await storage.delete(key).catch(() => undefined);
    }
    if (conversationId) {
      await prisma.conversation.deleteMany({ where: { id: conversationId } });
    }
    await prisma.document.deleteMany({ where: { id: { in: [docVisibleId, docSecondaryId].filter(Boolean) } } });
    if (spaceId) await prisma.space.deleteMany({ where: { id: spaceId } });
    if (userIds.length > 0) {
      await prisma.userAssignment.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
    if (auditorRoleId) {
      await prisma.rolePermission.deleteMany({ where: { roleId: auditorRoleId } });
      await prisma.role.deleteMany({ where: { id: auditorRoleId } });
    }
    if (schoolId) await prisma.school.deleteMany({ where: { id: schoolId } });
    await app.close();
  });

  const expectCitationAvailability = async (
    expectedDoc1Available: boolean,
    expectedDoc2Available = true,
    reason: 'reindexing' | 'removed' = 'removed',
  ) => {
    const token = await bearer(studentId);
    const detailRes = check(await http().get(`/conversations/${conversationId}`).set('Authorization', token), 200);
    const answerMsg = detailRes.body.messages.find((m: { id: string }) => m.id === answerMessageId);
    expect(answerMsg.content).toBe('Read the syllabus [1] and bring your lab manual [2].');
    expect(answerMsg.citations).toHaveLength(2);
    expect(answerMsg.citations[0]).toMatchObject({
      marker: 1,
      documentId: docVisibleId,
      versionId: docVisibleV1Id,
      versionNumber: 1,
      available: expectedDoc1Available,
      unavailableReason: expectedDoc1Available ? null : reason,
      // The saved excerpt always stays (#279).
      excerpt: 'Syllabus excerpt v1',
    });
    expect(answerMsg.citations[1]).toMatchObject({
      marker: 2,
      documentId: docSecondaryId,
      versionId: docSecondaryV1Id,
      available: expectedDoc2Available,
    });

    const msgsRes = check(
      await http().get(`/conversations/${conversationId}/messages`).set('Authorization', token),
      200,
    );
    expect(msgsRes.body[1].citations.map((c: { available: boolean }) => c.available)).toEqual([
      expectedDoc1Available,
      expectedDoc2Available,
    ]);

    const statusRes = check(
      await http()
        .get(`/conversations/${conversationId}/messages/${answerMessageId}/status`)
        .set('Authorization', token),
      200,
    );
    expect(statusRes.body.answer.citations.map((c: { available: boolean }) => c.available)).toEqual([
      expectedDoc1Available,
      expectedDoc2Available,
    ]);

    const savedRes = check(await http().get('/conversations/saved-answers').set('Authorization', token), 200);
    const saved = savedRes.body.data.find((item: { messageId: string }) => item.messageId === answerMessageId);
    expect(saved.message.citations.map((c: { available: boolean }) => c.available)).toEqual([
      expectedDoc1Available,
      expectedDoc2Available,
    ]);
  };

  it('tracks live visibility, version availability, and deletion per reader across all read and download routes', async () => {
    const studentToken = await bearer(studentId);
    const staffToken = await bearer(staffId);
    const adminToken = await bearer(schoolAdminId);
    const auditorToken = await bearer(auditorId);

    // 1. Initially visible to student: citations are available and cited historical v1 can be downloaded.
    await expectCitationAvailability(true, true);
    check(
      await http()
        .get(`/documents/${docVisibleId}/versions/${docVisibleV1Id}/download`)
        .set('Authorization', studentToken),
      200,
    );

    // 2. Withdraw access from student by restricting docVisible to STAFF only.
    await prisma.documentAccess.deleteMany({ where: { documentId: docVisibleId } });
    await prisma.documentAccess.create({
      data: {
        documentId: docVisibleId,
        schoolId,
        targetType: 'role',
        targetId: roleMap.STAFF,
        roleId: roleMap.STAFF,
      },
    });

    // Student sees marker [1] marked unavailable while text and markers remain intact; download is blocked (403).
    await expectCitationAvailability(false, true);
    const saveWhileRevoked = check(
      await http()
        .post('/conversations/saved-answers')
        .set('Authorization', studentToken)
        .send({ messageId: answerMessageId }),
      201,
    );
    expect(saveWhileRevoked.body.message.citations.map((c: { available: boolean }) => c.available)).toEqual([
      false,
      true,
    ]);
    check(
      await http()
        .get(`/documents/${docVisibleId}/versions/${docVisibleV1Id}/download`)
        .set('Authorization', studentToken),
      403,
    );
    check(
      await http().get(`/documents/${docVisibleId}/download`).set('Authorization', studentToken),
      403,
    );

    // Staff retains document access (200 for current v2), while an auditor without documents:manage sees unavailable in monitoring
    // and SchoolAdmin (who has documents:manage) still sees available: true while the document exists.
    check(await http().get(`/documents/${docVisibleId}/download`).set('Authorization', staffToken), 200);
    const auditorMon = check(
      await http().get(`/conversations/monitoring/${conversationId}`).set('Authorization', auditorToken),
      200,
    );
    expect(auditorMon.body.reportedAnswers[0].citations.map((c: { available: boolean }) => c.available)).toEqual([
      false,
      true,
    ]);
    const adminMon = check(
      await http().get(`/conversations/monitoring/${conversationId}`).set('Authorization', adminToken),
      200,
    );
    expect(adminMon.body.reportedAnswers[0].citations.map((c: { available: boolean }) => c.available)).toEqual([
      true,
      true,
    ]);

    // 3. Granting access back to school restores citation availability and download for student.
    await prisma.documentAccess.create({
      data: { documentId: docVisibleId, schoolId, targetType: 'school', targetId: schoolId },
    });
    await expectCitationAvailability(true, true);
    check(
      await http()
        .get(`/documents/${docVisibleId}/versions/${docVisibleV1Id}/download`)
        .set('Authorization', studentToken),
      200,
    );

    // 4. Marking the cited version non-available makes that citation unavailable even when v2 is still available.
    await prisma.documentVersion.update({ where: { id: docVisibleV1Id }, data: { status: 'error' } });
    await expectCitationAvailability(false, true);
    check(
      await http()
        .get(`/documents/${docVisibleId}/versions/${docVisibleV1Id}/download`)
        .set('Authorization', studentToken),
      403,
    );
    const adminMonBrokenVer = check(
      await http().get(`/conversations/monitoring/${conversationId}`).set('Authorization', adminToken),
      200,
    );
    expect(adminMonBrokenVer.body.reportedAnswers[0].citations[0].available).toBe(false);

    // While it is processed again, the reader is told that it comes back (#279)...
    await prisma.documentVersion.updateMany({ where: { documentId: docVisibleId }, data: { status: 'indexing' } });
    await expectCitationAvailability(false, true, 'reindexing');
    // ...unless they lost access meanwhile: they are not told more than that it is gone.
    await prisma.documentAccess.updateMany({ where: { documentId: docVisibleId, targetType: 'school' }, data: { targetType: 'none' } });
    await expectCitationAvailability(false, true, 'removed');
    await prisma.documentAccess.updateMany({ where: { documentId: docVisibleId, targetType: 'none' }, data: { targetType: 'school' } });
    await prisma.documentVersion.update({ where: { id: docVisibleV2Id }, data: { status: 'available' } });

    // Restore v1 to available before testing deletion.
    await prisma.documentVersion.update({ where: { id: docVisibleV1Id }, data: { status: 'available' } });

    // 5. Soft-deleting the source document marks the citation unavailable for everyone and returns 404 on download.
    await prisma.document.update({ where: { id: docVisibleId }, data: { deletedAt: new Date() } });
    await expectCitationAvailability(false, true);
    check(
      await http()
        .get(`/documents/${docVisibleId}/versions/${docVisibleV1Id}/download`)
        .set('Authorization', studentToken),
      404,
    );
    const adminMonDeleted = check(
      await http().get(`/conversations/monitoring/${conversationId}`).set('Authorization', adminToken),
      200,
    );
    expect(adminMonDeleted.body.reportedAnswers[0].citations.map((c: { available: boolean }) => c.available)).toEqual([
      false,
      true,
    ]);
  });
});
