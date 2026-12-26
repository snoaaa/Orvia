import { NotFoundException } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthenticatedUser } from '../../auth/types/authenticated-user.js';
import type { PrismaService } from '../../database/prisma.service.js';
import { ConversationMonitoringService } from './conversation-monitoring.service.js';

const admin = (scope: 'platform' | 'school', schoolIds: string[] = ['school-a']) =>
  ({
    id: 'admin-1',
    isPlatformAdmin: scope === 'platform',
    permissions: ['metrics:view'],
    schoolIds,
    assignments:
      scope === 'platform'
        ? [{ role: 'PLATFORM_ADMIN', scope: 'platform', schoolId: '', groupId: null, permissions: ['*'] }]
        : schoolIds.map((schoolId) => ({
            role: 'SCHOOL_ADMIN',
            scope: 'school',
            schoolId,
            groupId: null,
            permissions: ['metrics:view'],
          })),
  }) as unknown as AuthenticatedUser;

const conversation = (id: string, schoolId = 'school-a') => ({
  id,
  title: `Conversation ${id}`,
  userId: 'student-1',
  spaceId: 'space-1',
  createdAt: new Date('2026-11-20T09:00:00Z'),
  updatedAt: new Date('2026-11-20T09:05:00Z'),
  deletedAt: null,
  user: { id: 'student-1', fullName: 'Jane Dupont', email: 'jane@school.edu' },
  space: { id: 'space-1', name: 'Mathematics', school: { id: schoolId, name: 'School A' } },
  _count: { messages: 4 },
});

describe('ConversationMonitoringService (#129)', () => {
  const prisma = {
    conversation: { count: vi.fn(), findMany: vi.fn(), findFirst: vi.fn() },
    message: { findMany: vi.fn() },
    answerReport: { findMany: vi.fn() },
  };
  const service = new ConversationMonitoringService(prisma as unknown as PrismaService);
  const where = () => prisma.conversation.findMany.mock.calls[0][0].where;

  beforeEach(() => {
    vi.resetAllMocks();
    prisma.conversation.count.mockResolvedValue(2);
    prisma.conversation.findMany.mockResolvedValue([conversation('c1'), conversation('c2')]);
    prisma.answerReport.findMany.mockResolvedValue([
      { message: { conversationId: 'c1' } },
      { message: { conversationId: 'c1' } },
    ]);
  });

  describe('list', () => {
    it('gives metadata and report counts, newest activity first', async () => {
      const res = await service.list(admin('school'));
      expect(res).toMatchObject({ total: 2, page: 1, limit: 10, totalPages: 1 });
      expect(res.data[0]).toEqual({
        id: 'c1',
        title: 'Conversation c1',
        user: { id: 'student-1', fullName: 'Jane Dupont', email: 'jane@school.edu' },
        school: { id: 'school-a', name: 'School A' },
        space: { id: 'space-1', name: 'Mathematics' },
        messageCount: 4,
        reportCount: 2,
        createdAt: new Date('2026-11-20T09:00:00Z'),
        updatedAt: new Date('2026-11-20T09:05:00Z'),
      });
      expect(res.data[1].reportCount).toBe(0);
      const args = prisma.conversation.findMany.mock.calls[0][0];
      expect(args.orderBy).toEqual([{ updatedAt: 'desc' }, { id: 'desc' }]);
      // Metadata only: the list never loads messages.
      expect(args.include.messages).toBeUndefined();
      expect(prisma.message.findMany).not.toHaveBeenCalled();
    });

    it("limits a school admin to their schools, and to nothing for another school's id", async () => {
      await service.list(admin('school', ['school-a', 'school-b']));
      expect(where().AND[0]).toEqual({ deletedAt: null, space: { schoolId: { in: ['school-a', 'school-b'] } } });

      prisma.conversation.findMany.mockClear();
      await service.list(admin('school'), { schoolId: 'school-a' });
      expect(where().AND[0]).toEqual({ deletedAt: null, space: { schoolId: 'school-a' } });

      prisma.conversation.findMany.mockClear();
      const other = await service.list(admin('school'), { schoolId: 'school-z' });
      expect(other).toMatchObject({ data: [], total: 0 });
      expect(prisma.conversation.findMany).not.toHaveBeenCalled();
    });

    it('lets a platform admin see every school, or one', async () => {
      await service.list(admin('platform'));
      expect(where().AND[0]).toEqual({ deletedAt: null, space: {} });
      prisma.conversation.findMany.mockClear();
      await service.list(admin('platform'), { schoolId: 'school-z' });
      expect(where().AND[0]).toEqual({ deletedAt: null, space: { schoolId: 'school-z' } });
    });

    it('filters on user, activity dates and reports', async () => {
      await service.list(admin('school'), { user: 'dupont', from: '2026-11-01', to: '2026-11-30', reported: true });
      expect(where().AND.slice(1)).toEqual([
        { user: { OR: [{ fullName: { contains: 'dupont' } }, { email: { contains: 'dupont' } }] } },
        { updatedAt: { gte: new Date('2026-11-01') } },
        // A date alone includes the whole day.
        { updatedAt: { lte: new Date('2026-11-30T23:59:59.999Z') } },
        { messages: { some: { deletedAt: null, reports: { some: {} } } } },
      ]);

      prisma.conversation.findMany.mockClear();
      await service.list(admin('school'), { reported: false });
      expect(where().AND[1]).toEqual({ messages: { none: { deletedAt: null, reports: { some: {} } } } });
    });

    it('pages with the shared contract', async () => {
      prisma.conversation.count.mockResolvedValue(25);
      const res = await service.list(admin('school'), { page: 3, limit: 10 });
      expect(prisma.conversation.findMany.mock.calls[0][0]).toMatchObject({ skip: 20, take: 10 });
      expect(res.totalPages).toBe(3);
    });
  });

  describe('findOne', () => {
    const now = new Date('2026-11-20T09:00:00Z');
    const reportedAnswer = {
      id: 'm2',
      conversationId: 'c1',
      role: 'assistant',
      content: 'A derivative measures a rate of change [1].',
      modelUsed: 'mock-rag-v1',
      parameters: null,
      status: 'done',
      notEnoughEvidence: false,
      authSnapshot: {
        userId: 'student-1',
        schoolIds: ['school-a'],
        roleNames: ['STUDENT'],
        groupIds: ['group-1'],
        allowAllSchools: false,
      },
      createdAt: now,
      updatedAt: now,
      references: [
        {
          id: 'ref-1',
          marker: 1,
          documentVersionId: 'v1',
          pageOrImageId: 'page_3',
          excerpt: 'Rate of change',
          coordinates: null,
          documentVersion: { id: 'v1', documentId: 'd1', versionNo: 2, status: 'available', document: { title: 'Calculus', deletedAt: null } },
        },
      ],
      reports: [
        {
          id: 'r1',
          reason: 'incorrect_citation',
          feedback: 'Wrong page',
          createdAt: now,
          user: { id: 'student-1', fullName: 'Jane Dupont', email: 'jane@school.edu' },
        },
      ],
    };

    beforeEach(() => {
      prisma.conversation.findFirst.mockResolvedValue(conversation('c1'));
      prisma.message.findMany
        // The outline: no text.
        .mockResolvedValueOnce([
          { id: 'm1', role: 'user', _count: { reports: 0 } },
          { id: 'm2', role: 'assistant', _count: { reports: 1 } },
          { id: 'm3', role: 'user', _count: { reports: 0 } },
          { id: 'm4', role: 'assistant', _count: { reports: 0 } },
        ])
        .mockResolvedValueOnce([reportedAnswer])
        .mockResolvedValueOnce([{ id: 'm1', content: 'What is a derivative?', createdAt: now }]);
    });

    it('gives only the reported answers, with their question, citations and reports', async () => {
      const res = await service.findOne('c1', admin('school'));
      expect(res).toMatchObject({ id: 'c1', reportCount: 1, messageCount: 4 });
      expect(res.reportedAnswers).toHaveLength(1);
      expect(res.reportedAnswers[0]).toMatchObject({
        id: 'm2',
        content: 'A derivative measures a rate of change [1].',
        question: { id: 'm1', content: 'What is a derivative?' },
        citations: [expect.objectContaining({ marker: 1, documentName: 'Calculus', available: true })],
        authSnapshot: {
          userId: 'student-1',
          schoolIds: ['school-a'],
          roleNames: ['STUDENT'],
          groupIds: ['group-1'],
          allowAllSchools: false,
        },
        reports: [{ id: 'r1', reason: 'incorrect_citation', feedback: 'Wrong page', reporter: { fullName: 'Jane Dupont' } }],
      });
    });

    it('returns null for an answer stored without an access-context snapshot (#126)', async () => {
      prisma.message.findMany.mockReset();
      prisma.message.findMany
        .mockResolvedValueOnce([
          { id: 'm1', role: 'user', _count: { reports: 0 } },
          { id: 'm2', role: 'assistant', _count: { reports: 1 } },
        ])
        .mockResolvedValueOnce([{ ...reportedAnswer, authSnapshot: null }])
        .mockResolvedValueOnce([{ id: 'm1', content: 'What is a derivative?', createdAt: now }]);
      const res = await service.findOne('c1', admin('school'));
      expect(res.reportedAnswers[0].authSnapshot).toBeNull();
    });

    it('never reads the text of the other messages', async () => {
      await service.findOne('c1', admin('school'));
      const [outline, answers, questions] = prisma.message.findMany.mock.calls.map((c) => c[0]);
      expect(outline.select).toEqual({ id: true, role: true, _count: { select: { reports: true } } });
      expect(answers.where).toEqual({ id: { in: ['m2'] } });
      expect(questions.where).toEqual({ id: { in: ['m1'] } });
    });

    it("answers 404 for another school's conversation (filtered in the query)", async () => {
      prisma.conversation.findFirst.mockResolvedValue(null);
      await expect(service.findOne('c9', admin('school'))).rejects.toBeInstanceOf(NotFoundException);
      expect(prisma.conversation.findFirst.mock.calls[0][0].where).toEqual({
        id: 'c9',
        deletedAt: null,
        space: { schoolId: { in: ['school-a'] } },
      });
    });

    it('answers 404 without querying for an admin without any school', async () => {
      prisma.conversation.findFirst.mockClear();
      await expect(service.findOne('c1', admin('school', []))).rejects.toBeInstanceOf(NotFoundException);
      expect(prisma.conversation.findFirst).not.toHaveBeenCalled();
    });

    it('gives an empty list when nothing was reported', async () => {
      prisma.message.findMany.mockReset();
      prisma.message.findMany.mockResolvedValueOnce([{ id: 'm1', role: 'user', _count: { reports: 0 } }]);
      const res = await service.findOne('c1', admin('school'));
      expect(res.reportedAnswers).toEqual([]);
      expect(prisma.message.findMany).toHaveBeenCalledTimes(1);
    });

    it('marks citations unavailable when visibleDocumentIds excludes a cited document (#127)', async () => {
      const monitorWithDb = {
        ...prisma,
        document: { findMany: vi.fn().mockResolvedValue([]) },
      };
      const monitorService = new ConversationMonitoringService(monitorWithDb as unknown as PrismaService);
      const auditor = admin('school');
      auditor.assignments = [
        { role: 'AUDITOR', scope: 'school', schoolId: 'school-a', groupId: null, permissions: ['metrics:view'] },
      ];

      const res = await monitorService.findOne('c1', auditor);
      expect(res.reportedAnswers[0].citations[0].available).toBe(false);
    });
  });
});
