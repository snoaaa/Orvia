import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthenticatedUser } from '../../auth/types/authenticated-user.js';
import type { PrismaService } from '../../database/prisma.service.js';
import { ConversationsService } from './conversations.service.js';

describe('ConversationsService (#123)', () => {
  let service: ConversationsService;
  let mockPrisma: {
    conversation: {
      count: ReturnType<typeof vi.fn>;
      findMany: ReturnType<typeof vi.fn>;
      findFirst: ReturnType<typeof vi.fn>;
      updateMany: ReturnType<typeof vi.fn>;
      create: ReturnType<typeof vi.fn>;
    };
    space: {
      findFirst: ReturnType<typeof vi.fn>;
    };
    message: {
      findMany: ReturnType<typeof vi.fn>;
      findFirst: ReturnType<typeof vi.fn>;
    };
    savedAnswer: {
      findFirst: ReturnType<typeof vi.fn>;
      create: ReturnType<typeof vi.fn>;
      count: ReturnType<typeof vi.fn>;
      findMany: ReturnType<typeof vi.fn>;
      deleteMany: ReturnType<typeof vi.fn>;
    };
    answerReport: {
      create: ReturnType<typeof vi.fn>;
      count: ReturnType<typeof vi.fn>;
      findMany: ReturnType<typeof vi.fn>;
    };
    document: {
      findFirst: ReturnType<typeof vi.fn>;
    };
  };

  const student: AuthenticatedUser = {
    id: 'user-student-1',
    email: 'student@school.edu',
    fullName: 'Student One',
    status: 'ACTIVE',
    assignments: [],
    permissions: ['conversations:read'],
    schoolIds: ['school-1'],
    isPlatformAdmin: false,
    role: 'STUDENT',
    schoolId: 'school-1',
    sessionId: 'sess-1',
  };

  const platformAdmin: AuthenticatedUser = {
    ...student,
    id: 'user-platform-admin',
    email: 'admin@orvia.internal',
    isPlatformAdmin: true,
    role: 'PLATFORM_ADMIN',
    permissions: ['*'],
    schoolIds: [],
    schoolId: null,
  };

  beforeEach(() => {
    mockPrisma = {
      conversation: {
        count: vi.fn(),
        findMany: vi.fn(),
        findFirst: vi.fn(),
        updateMany: vi.fn(),
        create: vi.fn(),
      },
      space: {
        findFirst: vi.fn(),
      },
      message: {
        findMany: vi.fn(),
        findFirst: vi.fn(),
      },
      savedAnswer: {
        findFirst: vi.fn(),
        create: vi.fn(),
        count: vi.fn(),
        findMany: vi.fn(),
        deleteMany: vi.fn(),
      },
      answerReport: {
        create: vi.fn(),
        count: vi.fn(),
        findMany: vi.fn(),
      },
      document: {
        findFirst: vi.fn(),
      },
    };
    service = new ConversationsService(mockPrisma as unknown as PrismaService);
  });

  describe('findAll', () => {
    it('scopes to the caller userId (even for platform admin), excludes soft-deleted, orders newest first', async () => {
      mockPrisma.conversation.count.mockResolvedValueOnce(1);
      mockPrisma.conversation.findMany.mockResolvedValueOnce([
        {
          id: 'conv-1',
          userId: platformAdmin.id,
          spaceId: 'space-1',
          title: 'My Own Admin Chat',
          createdAt: new Date('2026-11-20T10:00:00Z'),
          updatedAt: new Date('2026-11-20T10:05:00Z'),
          space: { name: 'Math Space' },
          _count: { messages: 2 },
        },
      ]);

      const result = await service.findAll(platformAdmin, { page: 1, limit: 10 });

      expect(mockPrisma.conversation.count).toHaveBeenCalledWith({
        where: { userId: platformAdmin.id, deletedAt: null },
      });
      expect(mockPrisma.conversation.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId: platformAdmin.id, deletedAt: null },
          orderBy: [{ updatedAt: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
          skip: 0,
          take: 10,
        }),
      );
      expect(result.total).toBe(1);
      expect(result.totalPages).toBe(1);
      expect(result.data[0]).toMatchObject({
        id: 'conv-1',
        spaceName: 'Math Space',
        messageCount: 2,
      });
    });

    it('applies spaceId, q filter, and caps limit at 100', async () => {
      mockPrisma.conversation.count.mockResolvedValueOnce(0);
      mockPrisma.conversation.findMany.mockResolvedValueOnce([]);

      const result = await service.findAll(student, {
        page: 2,
        limit: 500,
        spaceId: 'space-9',
        q: 'algebra',
      });

      expect(mockPrisma.conversation.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            userId: student.id,
            deletedAt: null,
            spaceId: 'space-9',
            title: { contains: 'algebra' },
          },
          skip: 100,
          take: 100,
        }),
      );
      expect(result.limit).toBe(100);
      expect(result.totalPages).toBe(1);
    });
  });

  describe('findById', () => {
    it('throws NotFoundException if conversation does not exist or is soft-deleted', async () => {
      mockPrisma.conversation.findFirst.mockResolvedValueOnce(null);
      await expect(service.findById('conv-missing', student)).rejects.toThrow(NotFoundException);
    });

    it('throws NotFoundException when another user (even platform admin) requests someone else’s conversation', async () => {
      mockPrisma.conversation.findFirst.mockResolvedValueOnce({
        id: 'conv-1',
        userId: student.id,
        spaceId: 'space-1',
        title: 'Private Chat',
        messages: [],
      });

      await expect(service.findById('conv-1', platformAdmin)).rejects.toThrow(NotFoundException);
    });

    it('returns conversation detail with chronological messages and citation availability', async () => {
      mockPrisma.conversation.findFirst.mockResolvedValueOnce({
        id: 'conv-1',
        userId: student.id,
        spaceId: 'space-1',
        title: 'Calculus Help',
        createdAt: new Date('2026-11-20T09:00:00Z'),
        updatedAt: new Date('2026-11-20T09:01:00Z'),
        space: { name: 'Math' },
        messages: [
          {
            id: 'msg-1',
            conversationId: 'conv-1',
            role: 'user',
            content: 'What is a derivative?',
            modelUsed: 'default',
            parameters: null,
            status: 'completed',
            references: [],
            createdAt: new Date('2026-11-20T09:00:00Z'),
            updatedAt: new Date('2026-11-20T09:00:00Z'),
          },
          {
            id: 'msg-2',
            conversationId: 'conv-1',
            role: 'assistant',
            content: 'A derivative measures rate of change [1][2].',
            modelUsed: 'mock-rag',
            parameters: { temperature: 0.2 },
            status: 'completed',
            references: [
              {
                id: 'ref-1',
                marker: 1,
                documentVersionId: 'ver-1',
                pageOrImageId: 'page_3',
                excerpt: 'Rate of change excerpt',
                coordinates: '{"x":0.1,"y":0.2,"width":0.5,"height":0.1}',
                documentVersion: {
                  id: 'ver-1',
                  documentId: 'doc-1',
                  versionNo: 2,
                  status: 'available',
                  document: { title: 'Calculus Textbook', deletedAt: null },
                },
              },
              {
                id: 'ref-2',
                marker: 2,
                documentVersionId: 'ver-2',
                pageOrImageId: 'page_1',
                excerpt: 'Deleted doc excerpt',
                coordinates: null,
                documentVersion: {
                  id: 'ver-2',
                  documentId: 'doc-2',
                  versionNo: 1,
                  status: 'available',
                  document: { title: 'Old Syllabus', deletedAt: new Date('2026-11-19T00:00:00Z') },
                },
              },
            ],
            createdAt: new Date('2026-11-20T09:01:00Z'),
            updatedAt: new Date('2026-11-20T09:01:00Z'),
          },
        ],
      });

      const detail = await service.findById('conv-1', student);

      expect(detail.id).toBe('conv-1');
      expect(detail.spaceName).toBe('Math');
      expect(detail.messages).toHaveLength(2);
      // #119: stored statuses are given in the contract's states, and every message has the evidence flag.
      expect(detail.messages.map((m) => [m.status, m.notEnoughEvidence])).toEqual([
        ['done', false],
        ['done', false],
      ]);
      expect(detail.messages[0].citations).toEqual([]);
      expect(detail.messages[1].citations).toEqual([
        expect.objectContaining({
          id: 'ref-1',
          marker: 1,
          documentId: 'doc-1',
          versionId: 'ver-1',
          documentName: 'Calculus Textbook',
          versionNumber: 2,
          pageOrImageId: 'page_3',
          excerpt: 'Rate of change excerpt',
          zone: { x: 0.1, y: 0.2, width: 0.5, height: 0.1 },
          available: true,
        }),
        expect.objectContaining({
          id: 'ref-2',
          documentId: 'doc-2',
          available: false,
        }),
      ]);
    });
  });

  describe('findMessages', () => {
    it('throws NotFoundException if conversation does not belong to actor', async () => {
      mockPrisma.conversation.findFirst.mockResolvedValueOnce({ id: 'conv-1', userId: 'other-user' });
      await expect(service.findMessages('conv-1', student)).rejects.toThrow(NotFoundException);
      expect(mockPrisma.message.findMany).not.toHaveBeenCalled();
    });

    it('returns messages ordered chronologically with citations', async () => {
      mockPrisma.conversation.findFirst.mockResolvedValueOnce({ id: 'conv-1', userId: student.id });
      mockPrisma.message.findMany.mockResolvedValueOnce([
        {
          id: 'msg-1',
          conversationId: 'conv-1',
          role: 'user',
          content: 'Hello',
          modelUsed: 'default',
          parameters: null,
          status: 'completed',
          references: [],
          createdAt: new Date('2026-11-20T09:00:00Z'),
          updatedAt: new Date('2026-11-20T09:00:00Z'),
        },
      ]);

      const messages = await service.findMessages('conv-1', student);
      expect(messages).toHaveLength(1);
      expect(messages[0].id).toBe('msg-1');
    });
  });

  describe('askQuestion (#119)', () => {
    const question = { question: 'What is a derivative?' };

    it("answers with the pending answer of one of the caller's conversations", async () => {
      mockPrisma.conversation.findFirst.mockResolvedValueOnce({ id: 'conv-1' });
      const answer = await service.askQuestion('conv-1', question, student);

      expect(mockPrisma.conversation.findFirst).toHaveBeenCalledWith({
        where: { id: 'conv-1', userId: student.id, deletedAt: null },
        select: { id: true },
      });
      expect(answer).toMatchObject({
        conversationId: 'conv-1',
        role: 'assistant',
        content: '',
        status: 'pending',
        notEnoughEvidence: false,
        citations: [],
      });
      expect(answer.id).toMatch(/^[0-9a-f-]{36}$/);
    });

    it("answers 404 for an unknown or deleted conversation, or another user's", async () => {
      mockPrisma.conversation.findFirst.mockResolvedValueOnce(null);
      await expect(service.askQuestion('conv-1', question, student)).rejects.toThrow(NotFoundException);
    });
  });

  describe('rename (#124)', () => {
    it('renames an owned conversation using conditional updateMany', async () => {
      mockPrisma.conversation.findFirst
        .mockResolvedValueOnce({ id: 'conv-1', userId: student.id })
        .mockResolvedValueOnce({
          id: 'conv-1',
          userId: student.id,
          spaceId: 'space-1',
          title: 'New Title',
          createdAt: new Date('2026-11-20T09:00:00Z'),
          updatedAt: new Date('2026-11-20T09:05:00Z'),
          space: { name: 'Math' },
          _count: { messages: 2 },
        });
      mockPrisma.conversation.updateMany.mockResolvedValueOnce({ count: 1 });

      const updated = await service.rename('conv-1', { title: 'New Title' }, student);

      expect(mockPrisma.conversation.updateMany).toHaveBeenCalledWith({
        where: { id: 'conv-1', userId: student.id, deletedAt: null },
        data: { title: 'New Title' },
      });
      expect(updated.title).toBe('New Title');
      expect(updated.messageCount).toBe(2);
    });

    it('throws NotFoundException when renaming another user’s conversation or missing conversation', async () => {
      mockPrisma.conversation.findFirst.mockResolvedValueOnce({ id: 'conv-1', userId: student.id });
      await expect(service.rename('conv-1', { title: 'Hack' }, platformAdmin)).rejects.toThrow(NotFoundException);
      expect(mockPrisma.conversation.updateMany).not.toHaveBeenCalled();

      mockPrisma.conversation.findFirst.mockResolvedValueOnce(null);
      await expect(service.rename('conv-missing', { title: 'Nope' }, student)).rejects.toThrow(NotFoundException);
    });

    it('throws NotFoundException when deleted concurrently before updateMany (count === 0)', async () => {
      mockPrisma.conversation.findFirst.mockResolvedValueOnce({ id: 'conv-1', userId: student.id });
      mockPrisma.conversation.updateMany.mockResolvedValueOnce({ count: 0 });
      await expect(service.rename('conv-1', { title: 'Race' }, student)).rejects.toThrow(NotFoundException);
    });
  });

  describe('remove (#124)', () => {
    it('soft-deletes an owned conversation conditionally', async () => {
      mockPrisma.conversation.findFirst.mockResolvedValueOnce({ id: 'conv-1', userId: student.id });
      mockPrisma.conversation.updateMany.mockResolvedValueOnce({ count: 1 });

      await service.remove('conv-1', student);

      expect(mockPrisma.conversation.updateMany).toHaveBeenCalledWith({
        where: { id: 'conv-1', userId: student.id, deletedAt: null },
        data: {
          deletedAt: expect.any(Date),
          updatedAt: expect.any(Date),
          rollingSummary: null,
          rollingSummaryUpdatedAt: null,
        },
      });
    });

    it('throws NotFoundException when deleting another user’s, missing, or concurrently deleted conversation', async () => {
      mockPrisma.conversation.findFirst.mockResolvedValueOnce({ id: 'conv-1', userId: student.id });
      await expect(service.remove('conv-1', platformAdmin)).rejects.toThrow(NotFoundException);
      expect(mockPrisma.conversation.updateMany).not.toHaveBeenCalled();

      mockPrisma.conversation.findFirst.mockResolvedValueOnce({ id: 'conv-1', userId: student.id });
      mockPrisma.conversation.updateMany.mockResolvedValueOnce({ count: 0 });
      await expect(service.remove('conv-1', student)).rejects.toThrow(NotFoundException);
    });
  });

  describe('getMessageStatus (#122)', () => {
    it.each([
      ['pending', 'pending', false, false],
      ['generating', 'generating', false, false],
      ['streaming', 'generating', false, false],
      ['done', 'done', true, true],
      ['completed', 'done', true, true],
      ['failed', 'failed', false, false],
      // Same rule as every other route (#119): an empty or unknown status is not final.
      ['', 'pending', false, false],
    ])('maps stored status %s -> %s (ready=%s, answer=%s)', async (stored, expectedStatus, expectedReady, hasAnswer) => {
      mockPrisma.message.findFirst.mockResolvedValueOnce({
        id: 'msg-1',
        conversationId: 'conv-1',
        role: 'assistant',
        content: 'Answer text',
        modelUsed: 'mock-rag-v1',
        parameters: null,
        status: stored,
        references: [],
        ragMetric: stored === 'failed' ? { errorCode: 'RAG_TIMEOUT' } : null,
        conversation: { userId: student.id },
        createdAt: new Date('2026-11-21T00:00:00Z'),
        updatedAt: new Date('2026-11-21T00:00:05Z'),
      });

      const res = await service.getMessageStatus('conv-1', 'msg-1', student);

      expect(res.status).toBe(expectedStatus);
      expect(res.ready).toBe(expectedReady);
      expect(res.errorCode).toBe(stored === 'failed' ? 'RAG_TIMEOUT' : null);
      if (hasAnswer) {
        expect(res.answer).toMatchObject({ id: 'msg-1', content: 'Answer text' });
      } else {
        expect(res.answer).toBeNull();
      }
    });

    it('throws NotFoundException when polling missing message or another user’s message', async () => {
      mockPrisma.message.findFirst.mockResolvedValueOnce(null);
      await expect(service.getMessageStatus('conv-1', 'msg-missing', student)).rejects.toThrow(NotFoundException);

      mockPrisma.message.findFirst.mockResolvedValueOnce({
        id: 'msg-1',
        conversationId: 'conv-1',
        status: 'done',
        conversation: { userId: student.id },
        references: [],
      });
      await expect(service.getMessageStatus('conv-1', 'msg-1', platformAdmin)).rejects.toThrow(NotFoundException);
    });
  });

  describe('save, share, and report (#125)', () => {
    it('saves a completed assistant answer idempotently and rejects user/pending messages', async () => {
      mockPrisma.message.findFirst.mockResolvedValueOnce({
        id: 'msg-user',
        role: 'user',
        status: 'done',
        conversation: { id: 'conv-1', userId: student.id, title: 'Chat' },
        references: [],
      });
      await expect(service.saveAnswer({ messageId: 'msg-user' }, student)).rejects.toThrow(BadRequestException);

      mockPrisma.message.findFirst.mockResolvedValueOnce({
        id: 'msg-1',
        conversationId: 'conv-1',
        role: 'assistant',
        content: 'Answer',
        status: 'done',
        conversation: { id: 'conv-1', userId: student.id, title: 'Chat' },
        references: [],
      });
      mockPrisma.savedAnswer.findFirst.mockResolvedValueOnce({
        id: 'save-1',
        userId: student.id,
        messageId: 'msg-1',
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      const saved = await service.saveAnswer({ messageId: 'msg-1' }, student);
      expect(saved.id).toBe('save-1');
      expect(mockPrisma.savedAnswer.create).not.toHaveBeenCalled();
    });

    it('shares a "not enough evidence" answer without any source, shown or hidden (#119)', async () => {
      const shared = await (async () => {
        mockPrisma.message.findFirst.mockResolvedValueOnce({
          id: 'msg-1',
          conversationId: 'conv-1',
          role: 'assistant',
          content: 'The documents do not contain this.',
          status: 'done',
          conversation: { userId: student.id },
        });
        return service.createShareLink('conv-1', 'msg-1', student);
      })();
      mockPrisma.message.findFirst.mockResolvedValueOnce({
        id: 'msg-1',
        conversationId: 'conv-1',
        content: 'The documents do not contain this.',
        modelUsed: 'mock-rag',
        notEnoughEvidence: true,
        createdAt: new Date(),
        references: [
          {
            id: 'ref-1',
            marker: 1,
            documentVersionId: 'ver-2',
            pageOrImageId: 'page_2',
            excerpt: 'Secret excerpt',
            coordinates: null,
            documentVersion: {
              id: 'ver-2',
              documentId: 'doc-2',
              versionNo: 1,
              status: 'available',
              document: { title: 'Secret Doc', deletedAt: null },
            },
          },
        ],
      });

      const view = await service.getSharedAnswer(shared.shareToken, student);
      expect(view).toMatchObject({ notEnoughEvidence: true, citations: [], redactedCitationsCount: 0 });
      expect(mockPrisma.document.findFirst).not.toHaveBeenCalled();
    });

    it('creates a share link and strips citations invisible to the receiver', async () => {
      mockPrisma.message.findFirst.mockResolvedValueOnce({
        id: 'msg-1',
        conversationId: 'conv-1',
        role: 'assistant',
        content: 'Shared answer text',
        status: 'done',
        conversation: { userId: student.id },
      });
      const shared = await service.createShareLink('conv-1', 'msg-1', student);
      expect(shared.sharePath).toBe(`/conversations/shared/${shared.shareToken}`);

      // Now resolve as receiver: doc-1 visible, doc-2 invisible
      mockPrisma.message.findFirst.mockResolvedValueOnce({
        id: 'msg-1',
        conversationId: 'conv-1',
        content: 'Shared answer text',
        modelUsed: 'mock-rag',
        notEnoughEvidence: false,
        createdAt: new Date(),
        references: [
          {
            id: 'ref-1',
            marker: 1,
            documentVersionId: 'ver-1',
            pageOrImageId: 'page_1',
            excerpt: 'Visible excerpt',
            coordinates: null,
            documentVersion: {
              id: 'ver-1',
              documentId: 'doc-1',
              versionNo: 1,
              status: 'available',
              document: { title: 'Public Doc', deletedAt: null },
            },
          },
          {
            id: 'ref-2',
            marker: 2,
            documentVersionId: 'ver-2',
            pageOrImageId: 'page_2',
            excerpt: 'Secret excerpt',
            coordinates: null,
            documentVersion: {
              id: 'ver-2',
              documentId: 'doc-2',
              versionNo: 1,
              status: 'available',
              document: { title: 'Secret Doc', deletedAt: null },
            },
          },
        ],
      });
      mockPrisma.document.findFirst.mockResolvedValueOnce({ id: 'doc-1' }).mockResolvedValueOnce(null);

      const view = await service.getSharedAnswer(shared.shareToken, student);
      expect(view.citations).toHaveLength(1);
      expect(view.citations[0].documentId).toBe('doc-1');
      expect(view.redactedCitationsCount).toBe(1);
      expect(view.notEnoughEvidence).toBe(false);
    });

    it('scopes findReports to school admin schools and allows platform admin to see all', async () => {
      const schoolAdmin: AuthenticatedUser = {
        ...student,
        id: 'school-admin-1',
        role: 'SCHOOL_ADMIN',
        permissions: ['metrics:view'],
        assignments: [
          { role: 'SCHOOL_ADMIN', scope: 'school', schoolId: 'school-1', groupId: null, permissions: ['metrics:view'] },
        ],
      };

      // Filtering by another school returns empty without querying DB
      const crossSchool = await service.findReports(schoolAdmin, { schoolId: 'school-2' });
      expect(crossSchool.data).toEqual([]);
      expect(mockPrisma.answerReport.findMany).not.toHaveBeenCalled();

      // Own school queries with schoolId in ['school-1']
      mockPrisma.answerReport.count.mockResolvedValueOnce(0);
      mockPrisma.answerReport.findMany.mockResolvedValueOnce([]);
      await service.findReports(schoolAdmin, {});
      expect(mockPrisma.answerReport.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            message: expect.objectContaining({
              conversation: expect.objectContaining({
                space: { schoolId: { in: ['school-1'] } },
              }),
            }),
          }),
        }),
      );
    });
  });

  describe('RAG quota & budget guard integration (#265)', () => {
    it('blocks with friendly message when guard rejects quota without invoking ragService', async () => {
      const ragService = { query: vi.fn() };
      const accessFilterService = {
        buildUserQueryContext: vi.fn().mockResolvedValue({
          hasAccess: true,
          emptyAccessReason: null,
          requestId: 'req-265-1',
          accessFilter: {
            userId: student.id,
            schoolIds: ['school-1'],
            roleIds: [],
            groupIds: [],
            spaceIds: ['space-1'],
          },
          authorizedSpaceIds: ['space-1'],
          accessFilterSha256: 'a'.repeat(64),
          language: 'en',
          recentTurns: [],
          rollingSummary: null,
          queryRequest: {
            contractVersion: '1.0',
            requestId: 'req-265-1',
            conversationId: 'conv-1',
            messageId: 'msg-1',
            question: 'Any updates?',
            spaceIds: ['space-1'],
            language: 'en',
            accessFilter: { userId: student.id, schoolIds: ['school-1'], roleIds: [], groupIds: [], spaceIds: ['space-1'] },
            recentTurns: [],
            rollingSummary: null,
          },
        }),
        createEmptyAccessResponse: vi.fn(),
      };
      const blockedAnswer = {
        contractVersion: '1.0',
        requestId: 'req-265-1',
        id: 'msg-1',
        conversationId: 'conv-1',
        role: 'assistant' as const,
        content: 'You have reached your daily question limit (5). Please try again tomorrow.',
        modelUsed: 'policy-budget-limit',
        status: 'done' as const,
        notEnoughEvidence: true,
        citations: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      const budgetGuardService = {
        evaluateBeforeQuery: vi.fn().mockResolvedValue({
          decision: 'block',
          limitScope: 'user',
          warningReached: false,
          budgetExceeded: false,
          userQuestionsToday: 5,
          schoolQuestionsToday: 5,
          dailySpendUsd: 0,
          utilizationRatio: 0,
          blockedAnswer,
        }),
        executeFallbackQuery: vi.fn(),
        buildFriendlyLimitAnswer: vi.fn(),
      };
      mockPrisma.conversation.findFirst.mockResolvedValueOnce({
        id: 'conv-1',
        spaceId: 'space-1',
        space: { language: 'en', schoolId: 'school-1' },
      });

      const svc = new ConversationsService(
        mockPrisma as unknown as PrismaService,
        undefined,
        ragService as never,
        accessFilterService as never,
        undefined,
        budgetGuardService as never,
      );

      const res = await svc.queryRagWithUserContext('conv-1', { question: 'Any updates?' }, student, {
        messageId: 'msg-1',
      });
      expect(ragService.query).not.toHaveBeenCalled();
      expect(res.answer.status).toBe('done');
      expect(res.answer.modelUsed).toBe('policy-budget-limit');
      expect(res.answer.content).toContain('daily question limit');
    });

    it('falls back to friendly budget notice if configured fallback provider fails at 100% spend', async () => {
      const ragService = { query: vi.fn() };
      const accessFilterService = {
        buildUserQueryContext: vi.fn().mockResolvedValue({
          hasAccess: true,
          emptyAccessReason: null,
          requestId: 'req-265-2',
          accessFilter: {
            userId: student.id,
            schoolIds: ['school-1'],
            roleIds: [],
            groupIds: [],
            spaceIds: ['space-1'],
          },
          authorizedSpaceIds: ['space-1'],
          accessFilterSha256: 'b'.repeat(64),
          language: 'en',
          recentTurns: [],
          rollingSummary: null,
          queryRequest: {
            contractVersion: '1.0',
            requestId: 'req-265-2',
            conversationId: 'conv-1',
            messageId: 'msg-2',
            question: 'What is the syllabus?',
            spaceIds: ['space-1'],
            language: 'en',
            accessFilter: { userId: student.id, schoolIds: ['school-1'], roleIds: [], groupIds: [], spaceIds: ['space-1'] },
            recentTurns: [],
            rollingSummary: null,
          },
        }),
        createEmptyAccessResponse: vi.fn(),
      };
      const friendlyFallbackFailed = {
        contractVersion: '1.0',
        requestId: 'req-265-2',
        id: 'msg-2',
        conversationId: 'conv-1',
        role: 'assistant' as const,
        content: "The AI assistant's daily credit has been reached for today.",
        modelUsed: 'policy-budget-limit',
        status: 'done' as const,
        notEnoughEvidence: true,
        citations: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      const budgetGuardService = {
        evaluateBeforeQuery: vi.fn().mockResolvedValue({
          decision: 'fallback',
          limitScope: 'global_budget',
          warningReached: true,
          budgetExceeded: true,
          userQuestionsToday: 1,
          schoolQuestionsToday: 1,
          dailySpendUsd: 10.5,
          utilizationRatio: 1.05,
        }),
        executeFallbackQuery: vi.fn().mockRejectedValue(new Error('Fallback unreachable')),
        buildFriendlyLimitAnswer: vi.fn().mockReturnValue(friendlyFallbackFailed),
      };
      mockPrisma.conversation.findFirst.mockResolvedValueOnce({
        id: 'conv-1',
        spaceId: 'space-1',
        space: { language: 'en', schoolId: 'school-1' },
      });

      const svc = new ConversationsService(
        mockPrisma as unknown as PrismaService,
        undefined,
        ragService as never,
        accessFilterService as never,
        undefined,
        budgetGuardService as never,
      );

      const res = await svc.queryRagWithUserContext('conv-1', { question: 'What is the syllabus?' }, student, {
        messageId: 'msg-2',
      });
      expect(ragService.query).not.toHaveBeenCalled();
      expect(budgetGuardService.executeFallbackQuery).toHaveBeenCalledTimes(1);
      expect(res.answer.status).toBe('done');
      expect(res.answer.modelUsed).toBe('policy-budget-limit');
    });
  });

  describe('create (#121)', () => {
    it('persists a conversation owned by the caller for a visible space', async () => {
      mockPrisma.space.findFirst.mockResolvedValueOnce({ id: 'space-1', name: 'Math Space' });
      const now = new Date('2026-12-01T10:00:00Z');
      mockPrisma.conversation.create.mockResolvedValueOnce({
        id: 'conv-new',
        userId: student.id,
        spaceId: 'space-1',
        title: 'New chat',
        createdAt: now,
        updatedAt: now,
        space: { name: 'Math Space' },
      });

      const result = await service.create(
        { userId: student.id, spaceId: 'space-1', title: '  New chat  ' },
        student,
      );

      expect(mockPrisma.space.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ AND: expect.any(Array) }),
          select: { id: true, name: true },
        }),
      );
      expect(mockPrisma.conversation.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            userId: student.id,
            spaceId: 'space-1',
            title: 'New chat',
          }),
          include: { space: { select: { name: true } } },
        }),
      );
      expect(result).toMatchObject({
        id: 'conv-new',
        userId: student.id,
        spaceId: 'space-1',
        title: 'New chat',
        spaceName: 'Math Space',
      });
    });

    it('rejects a conversation for another user with 403 before touching the database', async () => {
      await expect(
        service.create({ userId: 'SOMEONE-ELSE', spaceId: 'space-1', title: 'Hi' }, student),
      ).rejects.toBeInstanceOf(ForbiddenException);

      expect(mockPrisma.space.findFirst).not.toHaveBeenCalled();
      expect(mockPrisma.conversation.create).not.toHaveBeenCalled();
    });

    it('answers 404 when the space is unknown or not visible to the caller', async () => {
      mockPrisma.space.findFirst.mockResolvedValueOnce(null);

      await expect(
        service.create({ userId: student.id, spaceId: 'space-hidden', title: 'Hi' }, student),
      ).rejects.toBeInstanceOf(NotFoundException);

      expect(mockPrisma.conversation.create).not.toHaveBeenCalled();
    });
  });

  describe('client request ids (#289)', () => {
    const KEY = '123e4567-e89b-42d3-a456-426614174099';
    const duplicate = () => new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' });

    it('returns the answer already created for the same key, without storing a second question', async () => {
      mockPrisma.conversation.findFirst.mockResolvedValueOnce({ id: 'conv-1' });
      mockPrisma.message.findFirst.mockResolvedValueOnce({ id: 'msg-first' });
      const createMany = vi.fn();
      (mockPrisma.message as unknown as Record<string, unknown>).createMany = createMany;
      const outcome = { replayed: false };

      const answer = await service.askQuestion('conv-1', { question: 'Again?', clientRequestId: KEY }, student, outcome);

      expect(mockPrisma.message.findFirst).toHaveBeenCalledWith({
        where: { conversationId: 'conv-1', clientRequestId: KEY },
        select: { id: true },
      });
      expect(answer).toMatchObject({ id: 'msg-first', conversationId: 'conv-1', status: 'pending' });
      expect(outcome.replayed).toBe(true);
      expect(createMany).not.toHaveBeenCalled();
    });

    it('stores the key on the assistant message the first time', async () => {
      mockPrisma.conversation.findFirst.mockResolvedValueOnce({ id: 'conv-1' });
      mockPrisma.message.findFirst.mockResolvedValueOnce(null);
      const createMany = vi.fn().mockResolvedValueOnce({ count: 2 });
      Object.assign(mockPrisma.message, { create: vi.fn(), createMany });
      const outcome = { replayed: false };
      vi.spyOn(service as unknown as { schedulePendingResolution: () => void }, 'schedulePendingResolution').mockImplementation(() => {});

      await service.askQuestion('conv-1', { question: 'First?', clientRequestId: KEY }, student, outcome);

      const rows = createMany.mock.calls[0][0].data as { role: string; clientRequestId: string | null }[];
      expect(rows.find((r) => r.role === 'assistant')?.clientRequestId).toBe(KEY);
      expect(rows.find((r) => r.role === 'user')?.clientRequestId).toBeUndefined();
      expect(outcome.replayed).toBe(false);
    });

    it('returns the existing answer when two identical requests race on the unique index', async () => {
      mockPrisma.conversation.findFirst.mockResolvedValueOnce({ id: 'conv-1' });
      mockPrisma.message.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'msg-winner' });
      Object.assign(mockPrisma.message, { create: vi.fn(), createMany: vi.fn().mockRejectedValueOnce(duplicate()) });
      const outcome = { replayed: false };

      const answer = await service.askQuestion('conv-1', { question: 'Q', clientRequestId: KEY }, student, outcome);

      expect(answer.id).toBe('msg-winner');
      expect(outcome.replayed).toBe(true);
    });

    it('does not hide other database errors', async () => {
      mockPrisma.conversation.findFirst.mockResolvedValueOnce({ id: 'conv-1' });
      mockPrisma.message.findFirst.mockResolvedValueOnce(null);
      Object.assign(mockPrisma.message, { create: vi.fn(), createMany: vi.fn().mockRejectedValueOnce(new Error('db down')) });

      await expect(service.askQuestion('conv-1', { question: 'Q', clientRequestId: KEY }, student)).rejects.toThrow('db down');
    });

    it('does not look for a replay when the question has no key', async () => {
      mockPrisma.conversation.findFirst.mockResolvedValueOnce({ id: 'conv-1' });
      await service.askQuestion('conv-1', { question: 'Q' }, student);
      expect(mockPrisma.message.findFirst).not.toHaveBeenCalled();
    });

    it('returns the conversation already created for the same key', async () => {
      const now = new Date('2026-12-01T10:00:00Z');
      mockPrisma.conversation.findFirst.mockResolvedValueOnce({
        id: 'conv-first',
        userId: student.id,
        spaceId: 'space-1',
        title: 'First',
        createdAt: now,
        updatedAt: now,
        space: { name: 'Math Space' },
      });
      const outcome = { replayed: false };

      const result = await service.create({ userId: student.id, spaceId: 'space-1', title: 'First', clientRequestId: KEY }, student, outcome);

      expect(mockPrisma.conversation.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { userId: student.id, clientRequestId: KEY } }),
      );
      expect(result.id).toBe('conv-first');
      expect(outcome.replayed).toBe(true);
      expect(mockPrisma.conversation.create).not.toHaveBeenCalled();
    });

    it('stores the key on a new conversation, and returns the winner when two requests race', async () => {
      mockPrisma.conversation.findFirst.mockResolvedValueOnce(null);
      mockPrisma.space.findFirst.mockResolvedValueOnce({ id: 'space-1', name: 'Math Space' });
      mockPrisma.conversation.create.mockRejectedValueOnce(duplicate());
      const now = new Date('2026-12-01T10:00:00Z');
      mockPrisma.conversation.findFirst.mockResolvedValueOnce({
        id: 'conv-winner',
        userId: student.id,
        spaceId: 'space-1',
        title: 'T',
        createdAt: now,
        updatedAt: now,
        space: { name: 'Math Space' },
      });
      const outcome = { replayed: false };

      const result = await service.create({ userId: student.id, spaceId: 'space-1', title: 'T', clientRequestId: KEY }, student, outcome);

      expect(mockPrisma.conversation.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ clientRequestId: KEY }) }),
      );
      expect(result.id).toBe('conv-winner');
      expect(outcome.replayed).toBe(true);
    });
  });

  describe('per-reader citation availability (#127)', () => {
    const citedRef = (id: string, documentId: string) => ({
      id,
      marker: id === 'ref-1' ? 1 : 2,
      documentVersionId: `ver-${documentId}`,
      pageOrImageId: 'page_1',
      excerpt: `Excerpt from ${documentId}`,
      coordinates: null,
      documentVersion: {
        id: `ver-${documentId}`,
        documentId,
        versionNo: 1,
        status: 'available',
        document: { title: `Title ${documentId}`, deletedAt: null },
      },
    });

    const citedAnswer = {
      id: 'msg-cited',
      conversationId: 'conv-1',
      role: 'assistant',
      content: 'Answer [1][2]',
      modelUsed: 'mock-rag',
      parameters: null,
      status: 'done',
      notEnoughEvidence: false,
      references: [citedRef('ref-1', 'doc-visible'), citedRef('ref-2', 'doc-revoked')],
      createdAt: new Date('2026-11-20T09:01:00Z'),
      updatedAt: new Date('2026-11-20T09:01:00Z'),
    };

    const withFindMany = (visibleIds: string[]) => {
      const findMany = vi.fn().mockResolvedValue(visibleIds.map((id) => ({ id })));
      return {
        findMany,
        svc: new ConversationsService({
          ...mockPrisma,
          document: { ...mockPrisma.document, findMany },
        } as unknown as PrismaService),
      };
    };

    it('marks citations unavailable on findById, findMessages, getMessageStatus, saveAnswer, and findSavedAnswers when doc access is revoked', async () => {
      const { findMany, svc } = withFindMany(['doc-visible']);

      mockPrisma.conversation.findFirst.mockResolvedValueOnce({
        id: 'conv-1',
        userId: student.id,
        spaceId: 'space-1',
        title: 'Chat',
        space: { name: 'Math' },
        messages: [citedAnswer],
      });
      const detail = await svc.findById('conv-1', student);
      expect(detail.messages[0].citations.map((c) => c.available)).toEqual([true, false]);

      mockPrisma.conversation.findFirst.mockResolvedValueOnce({ id: 'conv-1', userId: student.id });
      mockPrisma.message.findMany.mockResolvedValueOnce([citedAnswer]);
      const msgs = await svc.findMessages('conv-1', student);
      expect(msgs[0].citations.map((c) => c.available)).toEqual([true, false]);

      mockPrisma.message.findFirst.mockResolvedValueOnce({
        ...citedAnswer,
        conversation: { userId: student.id },
        ragMetric: null,
      });
      const status = await svc.getMessageStatus('conv-1', 'msg-cited', student);
      expect(status.answer?.citations.map((c) => c.available)).toEqual([true, false]);

      mockPrisma.message.findFirst.mockResolvedValueOnce({
        ...citedAnswer,
        conversation: { id: 'conv-1', userId: student.id, title: 'Chat' },
      });
      mockPrisma.savedAnswer.findFirst.mockResolvedValueOnce({
        id: 'save-1',
        userId: student.id,
        messageId: 'msg-cited',
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      const saved = await svc.saveAnswer({ messageId: 'msg-cited' }, student);
      expect(saved.message.citations.map((c) => c.available)).toEqual([true, false]);

      mockPrisma.savedAnswer.count.mockResolvedValueOnce(1);
      mockPrisma.savedAnswer.findMany.mockResolvedValueOnce([
        {
          id: 'save-1',
          userId: student.id,
          messageId: 'msg-cited',
          createdAt: new Date(),
          updatedAt: new Date(),
          message: { ...citedAnswer, conversation: { id: 'conv-1', title: 'Chat' } },
        },
      ]);
      const savedList = await svc.findSavedAnswers(student);
      expect(savedList.data[0].message.citations.map((c) => c.available)).toEqual([true, false]);
      expect(findMany).toHaveBeenCalledTimes(5);
    });
  });

  describe('rolling summary (#251)', () => {
    const answerWith = (parameters: Record<string, unknown> | null) => ({
      contractVersion: '1.0',
      requestId: 'req-251',
      id: 'msg-251',
      conversationId: 'conv-1',
      role: 'assistant' as const,
      content: 'An answer.',
      modelUsed: 'mock-rag-v1',
      parameters,
      status: 'done' as const,
      notEnoughEvidence: false,
      citations: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    function build(options: { storedSummary: string | null; parameters: Record<string, unknown> | null }) {
      mockPrisma.message = {
        findMany: vi.fn(),
        findFirst: vi.fn(),
        create: vi.fn(),
        createMany: vi.fn().mockResolvedValue({ count: 2 }),
        update: vi.fn().mockResolvedValue({}),
      };
      mockPrisma.conversation.updateMany.mockResolvedValue({ count: 1 });
      mockPrisma.conversation.findFirst.mockResolvedValueOnce({
        id: 'conv-1',
        spaceId: 'space-1',
        rollingSummary: options.storedSummary,
        space: { language: 'en', schoolId: 'school-1' },
      });
      const ragService = { query: vi.fn().mockResolvedValue(answerWith(options.parameters)) };
      const accessFilterService = {
        buildUserQueryContext: vi.fn().mockImplementation(async (input: { rollingSummary?: string | null }) => ({
          hasAccess: true,
          emptyAccessReason: null,
          requestId: 'req-251',
          accessFilter: { userId: student.id, schoolIds: ['school-1'], roleIds: [], groupIds: [], spaceIds: ['space-1'] },
          authorizedSpaceIds: ['space-1'],
          accessFilterSha256: 'c'.repeat(64),
          language: 'en',
          recentTurns: [],
          rollingSummary: input.rollingSummary ?? null,
          queryRequest: {
            contractVersion: '1.0',
            requestId: 'req-251',
            conversationId: 'conv-1',
            messageId: 'msg-251',
            question: 'And then?',
            spaceIds: ['space-1'],
            language: 'en',
            accessFilter: { userId: student.id, schoolIds: ['school-1'], roleIds: [], groupIds: [], spaceIds: ['space-1'] },
            recentTurns: [],
            rollingSummary: input.rollingSummary ?? null,
          },
        })),
        withholdRevokedSources: vi.fn().mockImplementation(async (_actor: unknown, _ctx: unknown, a: unknown) => a),
      };
      const svc = new ConversationsService(
        mockPrisma as unknown as PrismaService,
        undefined,
        ragService as never,
        accessFilterService as never,
      );
      return { svc, ragService, accessFilterService };
    }

    const ask = (svc: ConversationsService) =>
      svc.queryRagWithUserContext('conv-1', { question: 'And then?' }, student, { messageId: 'msg-251' });
    const summaryWrites = () =>
      mockPrisma.conversation.updateMany.mock.calls.filter(([arg]: [{ data: Record<string, unknown> }]) => 'rollingSummary' in arg.data);

    it('reads the stored summary of the owner conversation and sends it with the question', async () => {
      const { svc, accessFilterService } = build({ storedSummary: 'Earlier: exam dates.', parameters: null });
      await ask(svc);
      expect(mockPrisma.conversation.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'conv-1', userId: student.id, deletedAt: null },
          select: expect.objectContaining({ rollingSummary: true }),
        }),
      );
      expect(accessFilterService.buildUserQueryContext).toHaveBeenCalledWith(
        expect.objectContaining({ rollingSummary: 'Earlier: exam dates.' }),
      );
    });

    it('sends no summary when none is stored yet', async () => {
      const { svc, accessFilterService } = build({ storedSummary: null, parameters: null });
      await ask(svc);
      expect(accessFilterService.buildUserQueryContext).toHaveBeenCalledWith(expect.objectContaining({ rollingSummary: null }));
    });

    it('stores the refreshed summary, cut to the 4000 characters of the contract', async () => {
      const { svc } = build({
        storedSummary: 'old',
        parameters: { rollingSummary: ` ${'n'.repeat(4300)} `, rollingSummaryUpdated: true },
      });
      await ask(svc);
      const writes = summaryWrites();
      expect(writes).toHaveLength(1);
      expect(writes[0][0].where).toEqual({ id: 'conv-1', deletedAt: null });
      expect(writes[0][0].data.rollingSummary).toBe('n'.repeat(4000));
      expect(writes[0][0].data.rollingSummaryUpdatedAt).toBeInstanceOf(Date);
    });

    it('keeps the stored summary when the answer repeats it or carries none', async () => {
      for (const parameters of [
        { rollingSummary: 'old', rollingSummaryUpdated: false },
        { rollingSummaryUpdated: false },
        {},
        null,
      ]) {
        mockPrisma.conversation.updateMany.mockClear();
        const { svc } = build({ storedSummary: 'old', parameters });
        await ask(svc);
        expect(summaryWrites()).toHaveLength(0);
      }
    });

    it('still answers when the summary cannot be saved', async () => {
      const { svc } = build({ storedSummary: 'old', parameters: { rollingSummary: 'new', rollingSummaryUpdated: true } });
      mockPrisma.conversation.updateMany.mockImplementation(async (arg: { data: Record<string, unknown> }) => {
        if ('rollingSummary' in arg.data) throw new Error('db down');
        return { count: 1 };
      });
      const res = await ask(svc);
      expect(res.answer.status).toBe('done');
      expect(mockPrisma.message.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: 'done', content: 'An answer.' }) }),
      );
    });

    it('does not save the summary in the message parameters', async () => {
      const { svc } = build({
        storedSummary: null,
        parameters: { rollingSummary: 'private recap', rollingSummaryUpdated: true, temperature: 0.2 },
      });
      await ask(svc);
      const saved = mockPrisma.message.update.mock.calls.find(([arg]: [{ data: { status?: string } }]) => arg.data.status === 'done');
      expect(saved?.[0].data.parameters).toEqual({ rollingSummaryUpdated: true, temperature: 0.2 });
    });

    it('does not touch the summary when the answer fails', async () => {
      const { svc, ragService } = build({ storedSummary: 'old', parameters: null });
      ragService.query.mockRejectedValueOnce(new Error('RAG down'));
      await expect(ask(svc)).rejects.toThrow('RAG down');
      expect(summaryWrites()).toHaveLength(0);
    });

    it('clears the stored summary when the conversation is deleted', async () => {
      const { svc } = build({ storedSummary: 'old', parameters: null });
      mockPrisma.conversation.findFirst.mockReset();
      mockPrisma.conversation.findFirst.mockResolvedValueOnce({ id: 'conv-1', userId: student.id });
      mockPrisma.conversation.updateMany.mockClear();

      await svc.remove('conv-1', student);
      expect(mockPrisma.conversation.updateMany).toHaveBeenCalledWith({
        where: { id: 'conv-1', userId: student.id, deletedAt: null },
        data: expect.objectContaining({
          deletedAt: expect.any(Date),
          rollingSummary: null,
          rollingSummaryUpdatedAt: null,
        }),
      });
    });
  });

  describe('askQuestionStream (#258)', () => {
    type StoredMessage = Record<string, unknown>;
    let stored: Map<string, StoredMessage>;

    const finalAnswer = (overrides: Record<string, unknown> = {}) => ({
      contractVersion: '1.0',
      requestId: 'req-258',
      id: 'will-be-replaced',
      conversationId: 'conv-1',
      role: 'assistant' as const,
      content: 'Final verified text [1].',
      modelUsed: 'mock-rag-v1',
      parameters: null,
      status: 'done' as const,
      notEnoughEvidence: false,
      citations: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      ...overrides,
    });

    /** A fake database that remembers messages, so the final event can be read back like polling does. */
    function build(options: {
      queryStream?: (request: { messageId: string }) => AsyncGenerator<unknown, void, void>;
      query?: ReturnType<typeof vi.fn>;
      ownsConversation?: boolean;
    }) {
      stored = new Map();
      mockPrisma.message = {
        findMany: vi.fn(),
        create: vi.fn(),
        createMany: vi.fn().mockImplementation(async ({ data }: { data: StoredMessage[] }) => {
          for (const row of data) {
            stored.set(row.id as string, { ...row, parameters: null, references: [], deletedAt: null });
          }
          return { count: data.length };
        }),
        update: vi.fn().mockImplementation(async ({ where, data }: { where: { id: string }; data: StoredMessage }) => {
          stored.set(where.id, { ...stored.get(where.id), ...data, updatedAt: new Date() });
          return stored.get(where.id);
        }),
        findFirst: vi.fn().mockImplementation(async ({ where }: { where: { id: string } }) => {
          const row = stored.get(where.id);
          return row ? { ...row, conversation: { userId: student.id }, ragMetric: null } : null;
        }),
      };
      mockPrisma.conversation.updateMany.mockResolvedValue({ count: 1 });
      mockPrisma.conversation.findFirst.mockImplementation(async () =>
        options.ownsConversation === false
          ? null
          : { id: 'conv-1', spaceId: 'space-1', space: { language: 'en', schoolId: 'school-1' } },
      );
      const ragService = {
        query: options.query ?? vi.fn().mockImplementation(async (r: { messageId: string }) => finalAnswer({ id: r.messageId })),
        queryStream: options.queryStream,
      };
      const accessFilterService = {
        buildUserQueryContext: vi.fn().mockImplementation(async (input: { messageId: string }) => ({
          hasAccess: true,
          emptyAccessReason: null,
          requestId: 'req-258',
          accessFilter: { userId: student.id, schoolIds: ['school-1'], roleIds: [], groupIds: [], spaceIds: ['space-1'] },
          authorizedSpaceIds: ['space-1'],
          accessFilterSha256: 'd'.repeat(64),
          language: 'en',
          recentTurns: [],
          rollingSummary: null,
          queryRequest: {
            contractVersion: '1.0',
            requestId: 'req-258',
            conversationId: 'conv-1',
            messageId: input.messageId,
            question: 'Why?',
            spaceIds: ['space-1'],
            language: 'en',
            accessFilter: { userId: student.id, schoolIds: ['school-1'], roleIds: [], groupIds: [], spaceIds: ['space-1'] },
            recentTurns: [],
            rollingSummary: null,
          },
        })),
        withholdRevokedSources: vi.fn().mockImplementation(async (_a: unknown, _c: unknown, answer: unknown) => answer),
        createEmptyAccessResponse: vi.fn(),
      };
      const svc = new ConversationsService(mockPrisma as unknown as PrismaService, undefined, ragService as never, accessFilterService as never);
      return { svc, ragService, accessFilterService };
    }

    const readAll = async (source: AsyncIterable<{ type: string }>) => {
      const events: Array<Record<string, any>> = [];
      for await (const event of source) events.push(event as Record<string, any>);
      return events;
    };
    const settle = async (svc: ConversationsService) => {
      await svc.onModuleDestroy();
    };

    async function* streamOf(...events: unknown[]) {
      for (const event of events) yield event;
    }

    it('relays the deltas, then a final message identical to what polling returns', async () => {
      const { svc } = build({
        queryStream: (request) =>
          streamOf(
            { type: 'delta', index: 0, delta: 'Final verified ' },
            { type: 'delta', index: 1, delta: 'text [1].' },
            { type: 'final', replacedText: false, answer: finalAnswer({ id: request.messageId }) },
          ) as AsyncGenerator<unknown, void, void>,
      });

      const session = await svc.askQuestionStream('conv-1', { question: 'Why?' }, student);
      const events = await readAll(session.events);

      expect(events.map((e) => e.type)).toEqual(['delta', 'delta', 'final']);
      expect(events.slice(0, 2).map((e) => e.text)).toEqual(['Final verified ', 'text [1].']);
      const final = events[2];
      expect(final.replacedText).toBe(false);
      const polled = await svc.getMessageStatus('conv-1', session.messageId, student);
      expect(final.message).toEqual(polled.answer);
      expect(final.message.content).toBe('Final verified text [1].');
      expect(session.conversationId).toBe('conv-1');
      expect(stored.get(session.userMessageId)).toMatchObject({ role: 'user', content: 'Why?', status: 'done' });
      await settle(svc);
    });

    it('stores the answer once, at the end, exactly as the polling flow does', async () => {
      const { svc, ragService } = build({
        queryStream: (request) =>
          streamOf(
            { type: 'delta', index: 0, delta: 'Final verified text [1].' },
            { type: 'final', replacedText: false, answer: finalAnswer({ id: request.messageId }) },
          ) as AsyncGenerator<unknown, void, void>,
      });
      const session = await svc.askQuestionStream('conv-1', { question: 'Why?' }, student);
      await readAll(session.events);
      await settle(svc);

      const completions = mockPrisma.message.update.mock.calls.filter(([arg]: [{ data: { status?: string } }]) => arg.data.status === 'done');
      expect(completions).toHaveLength(1);
      expect(completions[0][0].data).toMatchObject({ content: 'Final verified text [1].', modelUsed: 'mock-rag-v1', notEnoughEvidence: false });
      expect(ragService.query).not.toHaveBeenCalled();
      expect(stored.get(session.messageId)).toMatchObject({ status: 'done', content: 'Final verified text [1].' });
    });

    it('says replacedText when the verified answer differs from what was streamed', async () => {
      const { svc } = build({
        queryStream: (request) =>
          streamOf(
            { type: 'delta', index: 0, delta: 'Unverified claim [9].' },
            { type: 'final', replacedText: true, answer: finalAnswer({ id: request.messageId, content: 'Safer answer.' }) },
          ) as AsyncGenerator<unknown, void, void>,
      });
      const session = await svc.askQuestionStream('conv-1', { question: 'Why?' }, student);
      const events = await readAll(session.events);
      expect(events.at(-1)).toMatchObject({ type: 'final', replacedText: true });
      expect(events.at(-1)?.message.content).toBe('Safer answer.');
      await settle(svc);
    });

    it('stores the refreshed rolling summary of a streamed answer, like the polling flow (#251)', async () => {
      const { svc } = build({
        queryStream: (request) =>
          streamOf(
            { type: 'delta', index: 0, delta: 'Final verified text [1].' },
            {
              type: 'final',
              replacedText: false,
              answer: finalAnswer({
                id: request.messageId,
                parameters: { rollingSummary: 'Streamed summary.', rollingSummaryUpdated: true },
              }),
            },
          ) as AsyncGenerator<unknown, void, void>,
      });
      const session = await svc.askQuestionStream('conv-1', { question: 'Why?' }, student);
      await readAll(session.events);
      await settle(svc);

      expect(mockPrisma.conversation.updateMany).toHaveBeenCalledWith({
        where: { id: 'conv-1', deletedAt: null },
        data: { rollingSummary: 'Streamed summary.', rollingSummaryUpdatedAt: expect.any(Date) },
      });
    });

    it('keeps generating and storing the answer when the client disconnects, and sends it nothing more', async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const { svc } = build({
        queryStream: async function* (request) {
          yield { type: 'delta', index: 0, delta: 'Part one. ' };
          await gate;
          yield { type: 'delta', index: 1, delta: 'Part two.' };
          yield { type: 'final', replacedText: false, answer: finalAnswer({ id: request.messageId, content: 'Part one. Part two.' }) };
        },
      });
      const session = await svc.askQuestionStream('conv-1', { question: 'Why?' }, student);
      const received: Array<Record<string, any>> = [];
      for await (const event of session.events as AsyncIterable<Record<string, any>>) {
        received.push(event);
        session.detach();
        break;
      }
      expect(received).toHaveLength(1);

      release();
      await settle(svc);

      // Nothing more reached the detached client, but the answer is stored and visible to polling.
      expect(await readAll(session.events)).toEqual([]);
      const polled = await svc.getMessageStatus('conv-1', session.messageId, student);
      expect(polled.status).toBe('done');
      expect(polled.answer?.content).toBe('Part one. Part two.');
    });

    it('sends an error event and marks the message failed when the RAG service fails', async () => {
      const { RagContractError } = await import('../../rag-client/index.js');
      const { svc } = build({
        queryStream: () =>
          (async function* () {
            yield { type: 'delta', index: 0, delta: 'Starting' };
            throw new RagContractError({ errorCode: 'RAG_TIMEOUT', message: 'upstream secret detail', retryable: true });
          })(),
      });
      const session = await svc.askQuestionStream('conv-1', { question: 'Why?' }, student);
      const events = await readAll(session.events);
      await settle(svc);

      expect(events.map((e) => e.type)).toEqual(['delta', 'error']);
      expect(events[1]).toEqual({
        type: 'error',
        code: 'RAG_TIMEOUT',
        message: 'The answer took too long to generate. Please try again.',
        retryable: true,
      });
      expect(JSON.stringify(events)).not.toContain('secret detail');
      expect(stored.get(session.messageId)).toMatchObject({ status: 'failed' });
      const polled = await svc.getMessageStatus('conv-1', session.messageId, student);
      expect(polled.status).toBe('failed');
    });

    it('fails the message when the stream ends without a final event', async () => {
      const { svc } = build({ queryStream: () => streamOf({ type: 'delta', index: 0, delta: 'Cut' }) as AsyncGenerator<unknown, void, void> });
      const session = await svc.askQuestionStream('conv-1', { question: 'Why?' }, student);
      const events = await readAll(session.events);
      await settle(svc);
      expect(events.map((e) => e.type)).toEqual(['delta', 'error']);
      expect(stored.get(session.messageId)).toMatchObject({ status: 'failed' });
    });

    it('falls back to the JSON query when the provider cannot stream, sending the answer as one delta', async () => {
      const { svc, ragService } = build({});
      const session = await svc.askQuestionStream('conv-1', { question: 'Why?' }, student);
      const events = await readAll(session.events);
      await settle(svc);
      expect(ragService.query).toHaveBeenCalledTimes(1);
      expect(events.map((e) => e.type)).toEqual(['delta', 'final']);
      expect(events[0]).toMatchObject({ index: 0, text: 'Final verified text [1].' });
      expect(events[1]).toMatchObject({ replacedText: false });
    });

    it('answers 404 before storing anything for a conversation that is not the caller\'s', async () => {
      const { svc } = build({ ownsConversation: false });
      await expect(svc.askQuestionStream('conv-1', { question: 'Why?' }, student)).rejects.toBeInstanceOf(NotFoundException);
      expect(mockPrisma.message.createMany).not.toHaveBeenCalled();
    });

    it('does not change the polling flow: askQuestion still answers pending and stores through query()', async () => {
      const { svc, ragService } = build({
        queryStream: () => streamOf() as AsyncGenerator<unknown, void, void>,
      });
      const pending = await svc.askQuestion('conv-1', { question: 'Why?' }, student);
      await settle(svc);
      expect(pending.status).toBe('pending');
      expect(ragService.query).toHaveBeenCalledTimes(1);
      const polled = await svc.getMessageStatus('conv-1', pending.id, student);
      expect(polled).toMatchObject({ status: 'done', ready: true });
    });
  });
});
