import { Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AuthenticatedUser } from '../auth/types/authenticated-user.js';
import { buildStructuredLogRecord, runWithRequestContext } from '../common/observability/index.js';
import type { PrismaService } from '../database/prisma.service.js';
import { MockRagService } from './mock-rag.service.js';
import { type BuiltUserRagQueryContext, hashRagAccessFilter, RagAccessFilterService } from './rag-access-filter.service.js';
import type { RagAnswerResponse } from './rag-client.types.js';
import { validateRagQueryRequest } from './rag-contract.validator.js';
import type { RagService } from './rag-service.interface.js';
import { ConversationsService } from '../conversations/services/conversations.service.js';

function makeActor(overrides: Partial<AuthenticatedUser> = {}): AuthenticatedUser {
  const schoolA = randomUUID();
  return {
    id: randomUUID(),
    email: 'student@school.edu',
    fullName: 'Student User',
    status: 'ACTIVE',
    assignments: [
      {
        role: 'STUDENT',
        scope: 'school',
        schoolId: schoolA,
        groupId: null,
        permissions: ['spaces:read', 'conversations:read', 'messages:send'],
      },
    ],
    roles: ['STUDENT'],
    permissions: ['spaces:read', 'conversations:read', 'messages:send'],
    schoolIds: [schoolA],
    isPlatformAdmin: false,
    role: 'STUDENT',
    schoolId: schoolA,
    sessionId: 'sess-219',
    ...overrides,
  };
}

describe('RagAccessFilterService & Server-Side Access Context (#219)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ['fr', 'en', 'fr'],
    ['en', 'fr', 'en'],
    [null, 'en', 'en'],
    [null, null, 'fr'],
  ] as const)('answers a user in %s, in a space in %s, in %s (#305)', async (userLanguage, spaceLanguage, expected) => {
    const actor = makeActor();
    const spaceId = randomUUID();
    const service = new RagAccessFilterService({
      group: { findMany: vi.fn().mockResolvedValue([]) },
      space: {
        findMany: vi.fn().mockResolvedValue([{ id: spaceId, schoolId: actor.schoolIds[0], language: spaceLanguage }]),
      },
      message: { findMany: vi.fn().mockResolvedValue([]) },
    } as unknown as PrismaService);

    const ctx = await service.buildUserQueryContext({
      actor,
      conversationId: randomUUID(),
      conversationSpaceId: spaceId,
      messageId: randomUUID(),
      question: 'When are the exams?',
      userLanguage,
    });
    expect(ctx.language).toBe(expected);
    expect(ctx.queryRequest?.language).toBe(expected);
  });

  it('derives server-side schools, roles, active groups, intersected spaces, language, turns, and summary while logging only filter hash', async () => {
    const actor = makeActor();
    const schoolA = actor.schoolIds[0];
    const allowedSpace = randomUUID();
    const forbiddenSpace = randomUUID();
    const groupFromDb = randomUUID();
    const convId = randomUUID();
    const msgId = randomUUID();

    const logSpy = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);

    const mockPrisma = {
      group: {
        findMany: vi.fn().mockResolvedValueOnce([{ id: groupFromDb }]),
      },
      space: {
        findMany: vi.fn().mockResolvedValueOnce([
          { id: allowedSpace, schoolId: schoolA, language: 'en' },
        ]),
      },
      message: {
        findMany: vi.fn().mockResolvedValueOnce([
          // Older turns outside default 10-turn window -> summarized into rollingSummary
          ...Array.from({ length: 12 }, (_, idx) => ({
            id: randomUUID(),
            role: idx % 2 === 0 ? 'user' : 'assistant',
            content: `Historical turn ${idx + 1} content`,
            status: 'done',
          })),
          // Unfinished pending assistant message must be skipped cleanly
          {
            id: msgId,
            role: 'assistant',
            content: '',
            status: 'pending',
          },
        ]),
      },
    };

    const service = new RagAccessFilterService(mockPrisma as unknown as PrismaService);

    const ctx = await runWithRequestContext('req-acl-219', () =>
      service.buildUserQueryContext({
        actor,
        conversationId: convId,
        conversationSpaceId: allowedSpace,
        messageId: msgId,
        question: 'Explain chapter 2 deadlines',
        // Caller tries to widen request by passing forbiddenSpace alongside allowedSpace
        requestedSpaceIds: [allowedSpace, forbiddenSpace],
      }),
    );

    expect(ctx.hasAccess).toBe(true);
    expect(ctx.emptyAccessReason).toBeNull();
    // Forbidden space was dropped by DB visibility + published + non-deleted query
    expect(ctx.authorizedSpaceIds).toEqual([allowedSpace]);
    expect(ctx.accessFilter).toEqual({
      userId: actor.id,
      schoolIds: [schoolA],
      roleNames: ['STUDENT'],
      groupIds: [groupFromDb],
      allowAllSchools: false,
    });
    expect(ctx.language).toBe('en');
    expect(ctx.recentTurns).toHaveLength(10);
    expect(ctx.recentTurns[0]?.content).toBe('Historical turn 3 content');
    expect(ctx.rollingSummary).toContain('Historical turn 1 content');
    expect(ctx.rollingSummary).toContain('Historical turn 2 content');
    expect(ctx.queryRequest).toMatchObject({
      contractVersion: '1.0',
      requestId: 'req-acl-219',
      conversationId: convId,
      messageId: msgId,
      spaceIds: [allowedSpace],
      language: 'en',
      accessFilter: ctx.accessFilter,
    });
    expect(() => validateRagQueryRequest(ctx.queryRequest!, ctx.requestId)).not.toThrow();

    // Ensure shared space query explicitly requires active space, visible spaces, and available non-deleted docs
    const spaceFindArgs = mockPrisma.space.findMany.mock.calls[0]?.[0] as { where: { AND: unknown[] } };
    expect(JSON.stringify(spaceFindArgs.where)).toContain('"deletedAt":null');
    expect(JSON.stringify(spaceFindArgs.where)).toContain('"status":"available"');

    // Task 3 (#219): verify logs contain ONLY accessFilterSha256, zero plaintext ACL IDs or roles!
    expect(logSpy).toHaveBeenCalled();
    const loggedRaw = JSON.stringify(logSpy.mock.calls);
    const expectedHash = hashRagAccessFilter(ctx.accessFilter, ctx.authorizedSpaceIds);
    expect(ctx.accessFilterSha256).toBe(expectedHash);
    expect(loggedRaw).toContain(expectedHash);
    expect(loggedRaw).not.toContain(actor.id);
    expect(loggedRaw).not.toContain(schoolA);
    expect(loggedRaw).not.toContain(groupFromDb);
    expect(loggedRaw).not.toContain(allowedSpace);
    expect(loggedRaw).not.toContain('STUDENT');

    const record = buildStructuredLogRecord('log', logSpy.mock.calls[0]?.[0], 'RagAccessFilterService');
    expect(record.accessFilterSha256).toBe(expectedHash);
  });

  it('caps recentTurns at 20 and rollingSummary at 4000 characters even with huge chat history', async () => {
    const actor = makeActor();
    const spaceId = randomUUID();
    const convId = randomUUID();

    const longMsgs = Array.from({ length: 50 }, (_, idx) => ({
      id: randomUUID(),
      role: idx % 2 === 0 ? 'user' : 'assistant',
      content: `Turn ${idx}: ${'x'.repeat(300)}`,
      status: 'completed',
    }));

    const mockPrisma = {
      group: { findMany: vi.fn().mockResolvedValueOnce([]) },
      space: { findMany: vi.fn().mockResolvedValueOnce([{ id: spaceId, schoolId: actor.schoolIds[0], language: 'fr' }]) },
      message: { findMany: vi.fn().mockResolvedValueOnce(longMsgs) },
    };

    const service = new RagAccessFilterService(mockPrisma as unknown as PrismaService);
    const ctx = await service.buildUserQueryContext({
      actor,
      conversationId: convId,
      conversationSpaceId: spaceId,
      messageId: randomUUID(),
      question: 'Résumé ?',
      maxRecentTurns: 99,
    });

    expect(ctx.recentTurns).toHaveLength(20);
    expect(ctx.rollingSummary).not.toBeNull();
    expect(ctx.rollingSummary!.length).toBeLessThanOrEqual(4000);
  });

  it('excludes non-school-read assignments and restricts PARENT_GUEST visibility in visibility filters', async () => {
    const schoolA = randomUUID();
    const guestActor = makeActor({
      schoolIds: [schoolA],
      role: 'PARENT_GUEST',
      roles: ['PARENT_GUEST'],
      assignments: [
        {
          role: 'PARENT_GUEST',
          scope: 'school',
          schoolId: schoolA,
          groupId: null,
          permissions: ['spaces:read', 'conversations:read', 'messages:send'],
        },
      ],
    });

    const mockPrisma = {
      group: { findMany: vi.fn().mockResolvedValueOnce([]) },
      space: { findMany: vi.fn().mockResolvedValueOnce([]) },
      message: { findMany: vi.fn() },
    };

    const service = new RagAccessFilterService(mockPrisma as unknown as PrismaService);
    const ctx = await service.buildUserQueryContext({
      actor: guestActor,
      conversationId: randomUUID(),
      conversationSpaceId: randomUUID(),
      messageId: randomUUID(),
      question: 'Puis-je voir le règlement général ?',
    });

    // Shared buildVisibilityContext excludes targetType: 'school' for PARENT_GUEST
    const spaceWhereStr = JSON.stringify(mockPrisma.space.findMany.mock.calls[0]?.[0]);
    expect(spaceWhereStr).not.toContain('"targetType":"school"');
    expect(ctx.hasAccess).toBe(false);
    expect(ctx.emptyAccessReason).toBe('no_permitted_spaces');
  });

  it('short-circuits with clear bilingual empty-access answer and ZERO RagService search calls when user has no access', async () => {
    const noScopeActor = makeActor({
      schoolIds: [],
      schoolId: null,
      role: null,
      roles: [],
      permissions: [],
      assignments: [],
    });

    const convId = randomUUID();
    const mockPrisma = {
      conversation: {
        findFirst: vi.fn().mockResolvedValue({
          id: convId,
          spaceId: randomUUID(),
          space: { language: 'fr' },
        }),
      },
      group: { findMany: vi.fn() },
      space: { findMany: vi.fn() },
      message: { findMany: vi.fn() },
    };

    const querySpy = vi.fn();
    const spyRagService: RagService = {
      providerName: 'mock',
      query: querySpy,
      triggerIngest: vi.fn(),
      getIngestJobStatus: vi.fn(),
      triggerReindex: vi.fn(),
      getReindexStatus: vi.fn(),
      cutoverReindex: vi.fn(),
      cancelReindex: vi.fn(),
      checkHealth: vi.fn(),
      getMetrics: vi.fn(),
    };

    const filterService = new RagAccessFilterService(mockPrisma as unknown as PrismaService);
    const convService = new ConversationsService(
      mockPrisma as unknown as PrismaService,
      undefined,
      spyRagService,
      filterService,
    );

    const { context, answer } = await convService.queryRagWithUserContext(
      convId,
      { question: 'Secret question', spaceIds: [randomUUID()] },
      noScopeActor,
    );

    expect(context.hasAccess).toBe(false);
    expect(context.emptyAccessReason).toBe('no_assignments');
    expect(querySpy).not.toHaveBeenCalled();
    expect(answer.notEnoughEvidence).toBe(true);
    expect(answer.citations).toEqual([]);
    expect(answer.modelUsed).toBe('policy-no-access');
    expect(answer.content).toContain('aucun document publié');

    // Authorized case invokes RagService with server-computed accessFilter (using MockRagService end-to-end)
    const schoolA = randomUUID();
    const spaceA = randomUUID();
    const authActor = makeActor({
      schoolIds: [schoolA],
      schoolId: schoolA,
      assignments: [
        {
          role: 'STUDENT',
          scope: 'school',
          schoolId: schoolA,
          groupId: null,
          permissions: ['spaces:read', 'conversations:read', 'messages:send'],
        },
      ],
    });
    const authPrisma = {
      conversation: {
        findFirst: vi.fn().mockResolvedValueOnce({
          id: convId,
          spaceId: spaceA,
          space: { language: 'en' },
        }),
      },
      group: { findMany: vi.fn().mockResolvedValueOnce([]) },
      space: { findMany: vi.fn().mockResolvedValueOnce([{ id: spaceA, schoolId: schoolA, language: 'en' }]) },
      message: { findMany: vi.fn().mockResolvedValueOnce([]) },
    };
    const mockRag = new MockRagService();
    const authConvService = new ConversationsService(
      authPrisma as unknown as PrismaService,
      undefined,
      mockRag,
      new RagAccessFilterService(authPrisma as unknown as PrismaService),
    );
    const okRes = await authConvService.queryRagWithUserContext(
      convId,
      { question: 'What is the exam date?', spaceIds: [spaceA] },
      authActor,
    );
    expect(okRes.context.hasAccess).toBe(true);
    expect(okRes.answer.notEnoughEvidence).toBe(false);
    expect(okRes.answer.citations).toHaveLength(1);
  });

  it('prevents cross-school role bleed when a multi-school user searches within one school space', async () => {
    const schoolA = randomUUID();
    const schoolB = randomUUID();
    const spaceA = randomUUID();
    const multiSchoolUser = makeActor({
      schoolIds: [schoolA, schoolB],
      roles: ['PARENT_GUEST', 'STUDENT'],
      assignments: [
        {
          role: 'PARENT_GUEST',
          scope: 'school',
          schoolId: schoolA,
          groupId: null,
          permissions: ['spaces:read', 'conversations:read', 'messages:send'],
        },
        {
          role: 'STUDENT',
          scope: 'school',
          schoolId: schoolB,
          groupId: null,
          permissions: ['spaces:read', 'conversations:read', 'messages:send'],
        },
      ],
    });

    const mockPrisma = {
      group: { findMany: vi.fn().mockResolvedValueOnce([]) },
      space: { findMany: vi.fn().mockResolvedValueOnce([{ id: spaceA, schoolId: schoolA, language: 'fr' }]) },
      message: { findMany: vi.fn().mockResolvedValueOnce([]) },
    };

    const service = new RagAccessFilterService(mockPrisma as unknown as PrismaService);
    const ctx = await service.buildUserQueryContext({
      actor: multiSchoolUser,
      conversationId: randomUUID(),
      conversationSpaceId: spaceA,
      messageId: randomUUID(),
      question: 'Documents partagés ?',
    });

    expect(ctx.hasAccess).toBe(true);
    expect(ctx.accessFilter.schoolIds).toEqual([schoolA]);
    // Critical security check: STUDENT role from School B must NOT bleed into School A query!
    expect(ctx.accessFilter.roleNames).toEqual(['PARENT_GUEST']);
  });

  it('includes roleIds for authorized schools in accessFilter and filter hash while excluding other schools', async () => {
    const schoolA = randomUUID();
    const schoolB = randomUUID();
    const roleGuestId = randomUUID();
    const roleStudentId = randomUUID();
    const spaceA = randomUUID();

    const userWithRoleIds = makeActor({
      assignments: [
        {
          role: 'PARENT_GUEST',
          roleId: roleGuestId.toUpperCase(),
          scope: 'school',
          schoolId: schoolA,
          groupId: null,
          permissions: ['spaces:read'],
        },
        {
          role: 'STUDENT',
          roleId: roleStudentId,
          scope: 'school',
          schoolId: schoolB,
          groupId: null,
          permissions: ['spaces:read'],
        },
      ],
      roles: ['PARENT_GUEST', 'STUDENT'],
      permissions: ['spaces:read'],
      schoolIds: [schoolA, schoolB],
    });

    const mockPrisma = {
      group: { findMany: vi.fn().mockResolvedValueOnce([]) },
      space: { findMany: vi.fn().mockResolvedValueOnce([{ id: spaceA, schoolId: schoolA, language: 'fr' }]) },
      message: { findMany: vi.fn().mockResolvedValueOnce([]) },
    };

    const service = new RagAccessFilterService(mockPrisma as unknown as PrismaService);
    const ctx = await service.buildUserQueryContext({
      actor: userWithRoleIds,
      conversationId: randomUUID(),
      conversationSpaceId: spaceA,
      messageId: randomUUID(),
      question: 'Documents accessibles par roleId ?',
    });

    expect(ctx.hasAccess).toBe(true);
    expect(ctx.accessFilter.roleNames).toEqual(['PARENT_GUEST']);
    expect(ctx.accessFilter.roleIds).toEqual([roleGuestId.toLowerCase()]);
    expect(ctx.accessFilterSha256).toBe(hashRagAccessFilter(ctx.accessFilter, ctx.authorizedSpaceIds));
    expect(() => validateRagQueryRequest(ctx.queryRequest!, ctx.requestId)).not.toThrow();
  });

  describe('withholdRevokedSources (#278)', () => {
    const readableDoc = randomUUID();
    const revokedDoc = randomUUID();
    const answer = (cited: string[], retrieved: string[] = cited) =>
      ({
        id: randomUUID(),
        content: 'Text of the sources [1]',
        notEnoughEvidence: false,
        citations: cited.map((documentId, i) => ({ id: randomUUID(), marker: i + 1, documentId, excerpt: 'Excerpt' })),
        retrievedPassages: retrieved.map((documentId, i) => ({ chunkId: `chunk-${i}`, score: 1, documentId })),
      }) as unknown as RagAnswerResponse;
    const context = { language: 'en', requestId: 'req-278' } as BuiltUserRagQueryContext;
    const setup = () => {
      const findMany = vi.fn().mockResolvedValue([{ id: readableDoc }]);
      return { findMany, service: new RagAccessFilterService({ document: { findMany } } as unknown as PrismaService) };
    };

    it('keeps an answer whose sources the reader can still open, without passages of other documents', async () => {
      const { service, findMany } = setup();
      const given = answer([readableDoc], [readableDoc, revokedDoc]);
      const kept = await service.withholdRevokedSources(makeActor(), context, given);
      expect(kept.content).toBe(given.content);
      expect(kept.citations).toEqual(given.citations);
      expect(kept.retrievedPassages?.map((p) => p.documentId)).toEqual([readableDoc]);
      expect(findMany.mock.calls[0][0].where.AND[0]).toEqual({ id: { in: [readableDoc, revokedDoc] } });
    });

    it('replaces the whole answer and updates metrics when one source is out of reach', async () => {
      vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const { service } = setup();
      const input = {
        ...answer([readableDoc, revokedDoc]),
        parameters: { temperature: 0.2, rollingSummary: 'From revoked doc', rollingSummaryUpdated: true },
        metrics: {
          modelUsed: 'mock-rag',
          latencyTotalMs: 12,
          retrievalMs: 5,
          rerankMs: 0,
          generationMs: 7,
          tokensIn: 10,
          tokensOut: 5,
          cost: 0,
          chunksRetrieved: 2,
          chunksUsed: 2,
          citationsValid: 2,
          citationsInvalid: 0,
          insufficientEvidence: false,
          status: 'success' as const,
          errorCode: null,
        },
      } as RagAnswerResponse;
      const withheld = await service.withholdRevokedSources(makeActor(), context, input);
      expect(withheld).toMatchObject({
        notEnoughEvidence: true,
        citations: [],
        retrievedPassages: [],
        parameters: { temperature: 0.2, rollingSummaryUpdated: false },
        metrics: { insufficientEvidence: true, chunksUsed: 0, citationsValid: 0 },
      });
      expect(JSON.stringify(withheld.parameters)).not.toContain('From revoked doc');
      expect(withheld.content).toContain('no longer available to you');
    });

    it('does not query the database for an answer without sources', async () => {
      const { service, findMany } = setup();
      const refusal = answer([]);
      expect(await service.withholdRevokedSources(makeActor(), context, refusal)).toBe(refusal);
      expect(findMany).not.toHaveBeenCalled();
    });
  });
});
