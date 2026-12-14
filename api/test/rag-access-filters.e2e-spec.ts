import { INestApplication, Logger, ValidationPipe } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { AuthUserService } from '../src/auth/services/auth-user.service.js';
import { TokenService } from '../src/auth/services/token.service.js';
import { ConversationsService } from '../src/conversations/services/conversations.service.js';
import { PrismaService } from '../src/database/prisma.service.js';
import { hashRagAccessFilter, RAG_SERVICE, type RagService } from '../src/rag-client/index.js';

/**
 * E2E DB verification for #219:
 * - Server computes `RagAccessFilter` + active/published/visible `spaceIds` strictly from `AuthenticatedUser` + DB.
 * - Client cannot pass `accessFilter` or widen `spaceIds` via request body.
 * - Attaches conversation language, bounded recent turns, rolling summary, and logs only filter hash.
 * - Users with empty access receive a clear refusal answer with zero RAG retrieval calls.
 */
describe('Backend RAG User Context & Access Filters (e2e) (#219)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let authUsers: AuthUserService;
  let tokens: TokenService;
  let conversations: ConversationsService;
  let ragService: RagService;

  const stamp = Date.now();
  const tag = `ACL219-${stamp}`;
  let schoolAId = '';
  let schoolBId = '';
  let roleStudentId = '';

  let classAId = '';
  let deletedGroupId = '';
  let otherClassId = '';

  let spaceAPublishedId = '';
  let spaceADraftOnlyId = '';
  let spaceADeletedId = '';
  let spaceAOtherClassId = '';
  let spaceAGuestUserId = '';
  let spaceBSchoolId = '';

  let studentUserId = '';
  let assignedStudentUserId = '';
  let guestParentUserId = '';
  let noScopeUserId = '';

  let studentConvId = '';
  let guestConvId = '';
  let noScopeConvId = '';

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
    authUsers = app.get(AuthUserService);
    tokens = app.get(TokenService);
    conversations = app.get(ConversationsService);
    ragService = app.get<RagService>(RAG_SERVICE);

    const roleStudent = await prisma.role.findUniqueOrThrow({ where: { name: 'STUDENT' } });
    const roleGuest = await prisma.role.findUniqueOrThrow({ where: { name: 'PARENT_GUEST' } });
    roleStudentId = roleStudent.id;

    schoolAId = (await prisma.school.create({ data: { name: `${tag} School A` } })).id;
    schoolBId = (await prisma.school.create({ data: { name: `${tag} School B` } })).id;

    classAId = (
      await prisma.group.create({ data: { schoolId: schoolAId, name: `${tag} 6e A`, type: 'class' } })
    ).id;
    deletedGroupId = (
      await prisma.group.create({
        data: { schoolId: schoolAId, name: `${tag} Deleted`, type: 'class', deletedAt: new Date() },
      })
    ).id;
    otherClassId = (
      await prisma.group.create({ data: { schoolId: schoolAId, name: `${tag} 6e B`, type: 'class' } })
    ).id;

    spaceAPublishedId = (
      await prisma.space.create({ data: { schoolId: schoolAId, name: `${tag} FR Handbook`, language: 'fr' } })
    ).id;
    spaceADraftOnlyId = (
      await prisma.space.create({ data: { schoolId: schoolAId, name: `${tag} Drafts`, language: 'fr' } })
    ).id;
    spaceADeletedId = (
      await prisma.space.create({
        data: { schoolId: schoolAId, name: `${tag} Deleted`, language: 'fr', deletedAt: new Date() },
      })
    ).id;
    spaceAOtherClassId = (
      await prisma.space.create({ data: { schoolId: schoolAId, name: `${tag} 6e B Only`, language: 'fr' } })
    ).id;
    spaceAGuestUserId = (
      await prisma.space.create({ data: { schoolId: schoolAId, name: `${tag} Guest EN Share`, language: 'en' } })
    ).id;
    spaceBSchoolId = (
      await prisma.space.create({ data: { schoolId: schoolBId, name: `${tag} School B Docs`, language: 'en' } })
    ).id;

    // Users
    studentUserId = (
      await prisma.user.create({
        data: { email: `e2e-219-student-${stamp}@school.edu`, fullName: 'Student 219', status: 'ACTIVE' },
      })
    ).id;
    await prisma.userAssignment.create({
      data: { userId: studentUserId, schoolId: schoolAId, roleId: roleStudent.id },
    });
    await prisma.groupMember.create({ data: { groupId: classAId, userId: studentUserId } });

    assignedStudentUserId = (
      await prisma.user.create({
        data: { email: `e2e-219-assigned-${stamp}@school.edu`, fullName: 'Assigned 219', status: 'ACTIVE' },
      })
    ).id;
    await prisma.userAssignment.create({
      data: { userId: assignedStudentUserId, schoolId: schoolAId, roleId: roleStudent.id, groupId: classAId },
    });
    await prisma.userAssignment.create({
      data: { userId: assignedStudentUserId, schoolId: schoolAId, roleId: roleStudent.id, groupId: deletedGroupId },
    });

    guestParentUserId = (
      await prisma.user.create({
        data: { email: `e2e-219-guest-${stamp}@school.edu`, fullName: 'Guest 219', status: 'ACTIVE' },
      })
    ).id;
    await prisma.userAssignment.create({
      data: { userId: guestParentUserId, schoolId: schoolAId, roleId: roleGuest.id },
    });

    noScopeUserId = (
      await prisma.user.create({
        data: { email: `e2e-219-empty-${stamp}@school.edu`, fullName: 'Empty 219', status: 'ACTIVE' },
      })
    ).id;

    const seedDoc = async (params: {
      spaceId: string;
      schoolId: string;
      title: string;
      status: 'available' | 'pending';
      deletedAt?: Date | null;
      access?: Array<{ targetType: 'school' | 'class' | 'user'; targetId: string }>;
    }) => {
      const doc = await prisma.document.create({
        data: { spaceId: params.spaceId, title: `${tag} ${params.title}`, deletedAt: params.deletedAt ?? null },
      });
      const ver = await prisma.documentVersion.create({
        data: {
          documentId: doc.id,
          storageKey: `e2e-219/${stamp}/${doc.id}.pdf`,
          mimeType: 'application/pdf',
          checksum: 'c'.repeat(64),
          status: params.status,
        },
      });
      await prisma.document.update({ where: { id: doc.id }, data: { currentVersionId: ver.id } });
      for (const rule of params.access ?? []) {
        await prisma.documentAccess.create({
          data: {
            documentId: doc.id,
            schoolId: params.schoolId,
            targetType: rule.targetType,
            targetId: rule.targetId,
            groupId: rule.targetType === 'class' ? rule.targetId : null,
            userId: rule.targetType === 'user' ? rule.targetId : null,
          },
        });
      }
      return doc;
    };

    // Published docs & restricted/draft/deleted docs
    await seedDoc({
      spaceId: spaceAPublishedId,
      schoolId: schoolAId,
      title: 'School A Class Guide',
      status: 'available',
      access: [
        { targetType: 'school', targetId: schoolAId },
        { targetType: 'class', targetId: classAId },
      ],
    });
    await seedDoc({
      spaceId: spaceADraftOnlyId,
      schoolId: schoolAId,
      title: 'Unpublished Draft',
      status: 'pending',
      access: [{ targetType: 'school', targetId: schoolAId }],
    });
    await seedDoc({
      spaceId: spaceADeletedId,
      schoolId: schoolAId,
      title: 'Doc Inside Deleted Space',
      status: 'available',
      access: [{ targetType: 'school', targetId: schoolAId }],
    });
    await seedDoc({
      spaceId: spaceAOtherClassId,
      schoolId: schoolAId,
      title: '6e B Only',
      status: 'available',
      access: [{ targetType: 'class', targetId: otherClassId }],
    });
    await seedDoc({
      spaceId: spaceAGuestUserId,
      schoolId: schoolAId,
      title: 'Explicit Guest Share',
      status: 'available',
      access: [{ targetType: 'user', targetId: guestParentUserId }],
    });
    await seedDoc({
      spaceId: spaceBSchoolId,
      schoolId: schoolBId,
      title: 'School B Confidential',
      status: 'available',
      access: [{ targetType: 'school', targetId: schoolBId }],
    });

    // Conversations & multi-turn history
    studentConvId = (
      await prisma.conversation.create({
        data: { userId: studentUserId, spaceId: spaceAPublishedId, title: `${tag} Student Chat` },
      })
    ).id;
    const baseTime = Date.now() - 60_000;
    for (let i = 0; i < 12; i += 1) {
      await prisma.message.create({
        data: {
          conversationId: studentConvId,
          role: i % 2 === 0 ? 'user' : 'assistant',
          content: `Turn #${i + 1} verified dialogue`,
          status: 'done',
          createdAt: new Date(baseTime + i * 1000),
          updatedAt: new Date(baseTime + i * 1000),
        },
      });
    }
    guestConvId = (
      await prisma.conversation.create({
        data: { userId: guestParentUserId, spaceId: spaceAGuestUserId, title: `${tag} Guest Chat` },
      })
    ).id;
    noScopeConvId = (
      await prisma.conversation.create({
        data: { userId: noScopeUserId, spaceId: spaceAPublishedId, title: `${tag} Empty User Chat` },
      })
    ).id;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { email: { contains: `-${stamp}@school.edu` } } });
    await prisma.school.deleteMany({ where: { name: { startsWith: tag } } });
    await app.close();
  });

  it('builds server-side access filters, resolves groups, prevents space widening, attaches turns/summary, and logs filter hash only', async () => {
    const querySpy = vi.spyOn(ragService, 'query');
    const logSpy = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);

    const actor = await authUsers.load(studentUserId);
    expect(actor).not.toBeNull();

    const { context, answer } = await conversations.queryRagWithUserContext(
      studentConvId,
      {
        question: 'Quelles sont les règles d’assiduité ?',
        // User attempts to widen into School B, unpublished draft space, deleted space, and 6e B space
        spaceIds: [
          spaceAPublishedId,
          spaceBSchoolId,
          spaceADraftOnlyId,
          spaceADeletedId,
          spaceAOtherClassId,
        ],
      },
      actor!,
    );

    expect(context.hasAccess).toBe(true);
    expect(context.authorizedSpaceIds).toEqual([spaceAPublishedId]);
    expect(context.accessFilter).toEqual({
      userId: studentUserId,
      schoolIds: [schoolAId],
      roleIds: [roleStudentId],
      roleNames: ['STUDENT'],
      groupIds: [classAId],
      allowAllSchools: false,
    });
    expect(context.language).toBe('fr');
    expect(context.recentTurns).toHaveLength(10);
    expect(context.rollingSummary).toContain('Turn #1 verified dialogue');
    expect(context.rollingSummary).toContain('Turn #2 verified dialogue');

    expect(querySpy).toHaveBeenCalledTimes(1);
    expect(querySpy.mock.calls[0]?.[0]).toMatchObject({
      spaceIds: [spaceAPublishedId],
      language: 'fr',
      accessFilter: context.accessFilter,
    });
    expect(answer.notEnoughEvidence).toBe(false);
    expect(answer.citations).toHaveLength(1);

    // Filter hash logged, NEVER plaintext school/group/space/user/role fields
    const expectedHash = hashRagAccessFilter(context.accessFilter, context.authorizedSpaceIds);
    const logsSerialized = JSON.stringify(logSpy.mock.calls);
    expect(logsSerialized).toContain(expectedHash);
    expect(logsSerialized).not.toContain(studentUserId);
    expect(logsSerialized).not.toContain(schoolAId);
    expect(logsSerialized).not.toContain(classAId);
    expect(logsSerialized).not.toContain(spaceAPublishedId);
    expect(logsSerialized).not.toContain('STUDENT');
  });

  it('resolves group_id assignments while excluding soft-deleted groups', async () => {
    const assignedActor = await authUsers.load(assignedStudentUserId);
    expect(assignedActor).not.toBeNull();

    const conv = await prisma.conversation.create({
      data: { userId: assignedStudentUserId, spaceId: spaceAPublishedId, title: `${tag} Assigned` },
    });
    const ctx = await conversations.prepareRagQueryContext(
      conv.id,
      { question: 'Test groups', spaceIds: [spaceAPublishedId] },
      assignedActor!,
    );

    expect(ctx.accessFilter.groupIds).toEqual([classAId]);
    expect(ctx.accessFilter.groupIds).not.toContain(deletedGroupId);
  });

  it('enforces PARENT_GUEST isolation: blocks school-wide spaces with ZERO retrieval and allows explicit user shares', async () => {
    const querySpy = vi.spyOn(ragService, 'query');
    const guestActor = await authUsers.load(guestParentUserId);
    expect(guestActor).not.toBeNull();

    // Asking against school-wide space yields empty filter -> ZERO retrieval calls
    const denied = await conversations.queryRagWithUserContext(
      guestConvId,
      { question: 'What is in the school handbook?', spaceIds: [spaceAPublishedId] },
      guestActor!,
    );
    expect(denied.context.hasAccess).toBe(false);
    expect(denied.answer.notEnoughEvidence).toBe(true);
    expect(denied.answer.citations).toEqual([]);
    expect(querySpy).not.toHaveBeenCalled();

    // Asking inside explicitly user-shared English space uses 'en' and invokes RagService once
    const allowed = await conversations.queryRagWithUserContext(
      guestConvId,
      { question: 'What was shared with me?', spaceIds: [spaceAGuestUserId] },
      guestActor!,
    );
    expect(allowed.context.hasAccess).toBe(true);
    expect(allowed.context.language).toBe('en');
    expect(allowed.context.authorizedSpaceIds).toEqual([spaceAGuestUserId]);
    expect(querySpy).toHaveBeenCalledTimes(1);
  });

  it('returns clear empty-access refusal with ZERO RagService retrieval calls for users without access', async () => {
    const querySpy = vi.spyOn(ragService, 'query');
    const emptyActor = await authUsers.load(noScopeUserId);
    expect(emptyActor).not.toBeNull();

    const { context, answer } = await conversations.queryRagWithUserContext(
      noScopeConvId,
      { question: 'Any document?', spaceIds: [spaceAPublishedId] },
      emptyActor!,
    );

    expect(context.hasAccess).toBe(false);
    expect(context.emptyAccessReason).toBe('no_assignments');
    expect(answer.notEnoughEvidence).toBe(true);
    expect(answer.citations).toEqual([]);
    expect(answer.modelUsed).toBe('policy-no-access');
    expect(querySpy).not.toHaveBeenCalled();
  });

  it('rejects client attempts to inject accessFilter or privileges via POST /conversations/:id/messages HTTP body', async () => {
    const bearer = `Bearer ${(await tokens.issueAccessToken(studentUserId)).accessToken}`;
    const http = request(app.getHttpServer());

    await http
      .post(`/conversations/${studentConvId}/messages`)
      .set('Authorization', bearer)
      .send({
        question: 'Can I bypass ACL?',
        accessFilter: {
          userId: studentUserId,
          schoolIds: [schoolBId],
          roleNames: ['PLATFORM_ADMIN'],
          groupIds: [],
          allowAllSchools: true,
        },
      })
      .expect(400);

    await http
      .post(`/conversations/${studentConvId}/messages`)
      .set('Authorization', bearer)
      .send({ question: 'Legit question', allowAllSchools: true })
      .expect(400);
  });
});
