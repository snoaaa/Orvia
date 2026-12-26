import { Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { AuthenticatedUser } from '../../auth/types/authenticated-user.js';
import { schoolsWithPermission } from '../../auth/utils/school-scope.util.js';
import { PrismaService } from '../../database/prisma.service.js';
import type { ListMonitoredConversationsQueryDto } from '../dto/list-monitored-conversations-query.dto.js';
import {
  MonitoredConversationDetailEntity,
  MonitoredConversationEntity,
  MonitoredPlaceEntity,
  MonitoredQuestionEntity,
  MonitoredReportEntity,
  MonitoredUserEntity,
  PaginatedMonitoredConversationsEntity,
  ReportedAnswerEntity,
} from '../entities/monitored-conversation.entity.js';
import { MessageMapper } from '../mappers/index.js';
import { MESSAGE_INCLUDE, resolveCitationVisibilityOptions } from './conversations.service.js';

/** Permission of the monitoring routes: the same as the reports list (platform and school admins). */
export const MONITORING_PERMISSION = 'metrics:view';

const LIST_INCLUDE = {
  user: { select: { id: true, fullName: true, email: true } },
  space: { select: { id: true, name: true, school: { select: { id: true, name: true } } } },
  _count: { select: { messages: { where: { deletedAt: null } } } },
} satisfies Prisma.ConversationInclude;

type ListedConversation = Prisma.ConversationGetPayload<{ include: typeof LIST_INCLUDE }>;

const REPORT_INCLUDE = {
  user: { select: { id: true, fullName: true, email: true } },
} satisfies Prisma.AnswerReportInclude;

/**
 * Admin monitoring of conversations (#129, spec §4.5).
 *
 * Scope: platform admins see every school; school admins only their school(s) (`metrics:view`), filtered in
 * the query, so another school's conversation is never loaded (404).
 *
 * Privacy: admins get the metadata of every conversation of their scope, but the text only of **reported
 * answers** and the question just before each. The other messages are counted, never read.
 */
@Injectable()
export class ConversationMonitoringService {
  constructor(private readonly prisma: PrismaService) {}

  async list(
    actor: AuthenticatedUser,
    query: ListMonitoredConversationsQueryDto = {},
  ): Promise<PaginatedMonitoredConversationsEntity> {
    const page = Math.max(1, query.page ?? 1);
    const limit = Math.min(100, Math.max(1, query.limit ?? 10));
    const empty = () => new PaginatedMonitoredConversationsEntity({ data: [], total: 0, page, limit, totalPages: 1 });

    const space = this.spaceScope(actor, query.schoolId);
    if (space === null) return empty();

    const reportedMessage: Prisma.MessageWhereInput = { deletedAt: null, reports: { some: {} } };
    const conditions: Prisma.ConversationWhereInput[] = [
      { deletedAt: null, space },
      ...(query.user
        ? [{ user: { OR: [{ fullName: { contains: query.user } }, { email: { contains: query.user } }] } }]
        : []),
      ...(query.from ? [{ updatedAt: { gte: new Date(query.from) } }] : []),
      ...(query.to ? [{ updatedAt: { lte: endOf(query.to) } }] : []),
      ...(query.reported === true ? [{ messages: { some: reportedMessage } }] : []),
      ...(query.reported === false ? [{ messages: { none: reportedMessage } }] : []),
    ];
    const where: Prisma.ConversationWhereInput = { AND: conditions };

    const [total, conversations] = await Promise.all([
      this.prisma.conversation.count({ where }),
      this.prisma.conversation.findMany({
        where,
        include: LIST_INCLUDE,
        orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    const reportCounts = await this.reportCounts(conversations.map((c) => c.id));
    return new PaginatedMonitoredConversationsEntity({
      data: conversations.map((c) => toListEntity(c, reportCounts.get(c.id) ?? 0)),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit) || 1,
    });
  }

  async findOne(id: string, actor: AuthenticatedUser): Promise<MonitoredConversationDetailEntity> {
    const space = this.spaceScope(actor);
    const conversation =
      space === null
        ? null
        : await this.prisma.conversation.findFirst({ where: { id, deletedAt: null, space }, include: LIST_INCLUDE });
    if (!conversation) throw new NotFoundException(`Conversation with ID ${id} not found`);

    // The outline of the conversation, without any text: which messages are reported answers, and which
    // question precedes each.
    const outline = await this.prisma.message.findMany({
      where: { conversationId: id, deletedAt: null },
      select: { id: true, role: true, _count: { select: { reports: true } } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const questionOf = new Map<string, string>();
    let lastQuestion: string | null = null;
    for (const message of outline) {
      if (message.role === 'user') lastQuestion = message.id;
      else if (message.role === 'assistant' && message._count.reports > 0 && lastQuestion) {
        questionOf.set(message.id, lastQuestion);
      }
    }
    const reportedIds = outline.filter((m) => m.role === 'assistant' && m._count.reports > 0).map((m) => m.id);

    // Only now read text, and only of the reported answers and their questions.
    const [answers, questions] = await Promise.all([
      reportedIds.length === 0
        ? []
        : this.prisma.message.findMany({
            where: { id: { in: reportedIds } },
            include: {
              ...MESSAGE_INCLUDE,
              reports: { include: REPORT_INCLUDE, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
            },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          }),
      questionOf.size === 0
        ? []
        : this.prisma.message.findMany({
            where: { id: { in: [...new Set(questionOf.values())] } },
            select: { id: true, content: true, createdAt: true },
          }),
    ]);
    const questionById = new Map(questions.map((q) => [q.id, q]));
    const citationOptions = await resolveCitationVisibilityOptions(this.prisma, actor, answers);

    const reportedAnswers = answers.map((answer) => {
      const entity = MessageMapper.toEntity(answer, { ...citationOptions, includeAuthSnapshot: true });
      const question = questionById.get(questionOf.get(answer.id) ?? '');
      return new ReportedAnswerEntity({
        id: answer.id,
        content: answer.content,
        modelUsed: entity.modelUsed,
        notEnoughEvidence: entity.notEnoughEvidence,
        citations: entity.citations,
        authSnapshot: entity.authSnapshot ?? null,
        question: question ? new MonitoredQuestionEntity(question) : null,
        reports: answer.reports.map(
          (r) =>
            new MonitoredReportEntity({
              id: r.id,
              reason: r.reason,
              feedback: r.feedback ?? null,
              reporter: new MonitoredUserEntity(r.user),
              createdAt: r.createdAt,
            }),
        ),
        createdAt: answer.createdAt,
      });
    });

    const reportCount = reportedAnswers.reduce((sum, a) => sum + a.reports.length, 0);
    return new MonitoredConversationDetailEntity({ ...toListFields(conversation, reportCount), reportedAnswers });
  }

  /**
   * The spaces the actor may monitor, as a filter on the conversation's space: every space for platform admins,
   * the spaces of the actor's schools otherwise, narrowed to `schoolId` when given. Null when nothing can match
   * (no school, or a `schoolId` outside the actor's schools).
   */
  private spaceScope(actor: AuthenticatedUser, schoolId?: string): Prisma.SpaceWhereInput | null {
    const scope = schoolsWithPermission(actor, MONITORING_PERMISSION);
    if (scope === 'all') return schoolId ? { schoolId } : {};
    if (scope.length === 0 || (schoolId && !scope.includes(schoolId))) return null;
    return { schoolId: schoolId ?? { in: scope } };
  }

  /** Number of reports per conversation (on its live messages). */
  private async reportCounts(conversationIds: string[]): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    if (conversationIds.length === 0) return counts;
    const reports = await this.prisma.answerReport.findMany({
      where: { message: { conversationId: { in: conversationIds }, deletedAt: null } },
      select: { message: { select: { conversationId: true } } },
    });
    for (const r of reports) counts.set(r.message.conversationId, (counts.get(r.message.conversationId) ?? 0) + 1);
    return counts;
  }
}

function toListFields(c: ListedConversation, reportCount: number) {
  return {
    id: c.id,
    title: c.title,
    user: new MonitoredUserEntity(c.user),
    school: new MonitoredPlaceEntity(c.space.school),
    space: new MonitoredPlaceEntity({ id: c.space.id, name: c.space.name }),
    messageCount: c._count.messages,
    reportCount,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  };
}

function toListEntity(c: ListedConversation, reportCount: number): MonitoredConversationEntity {
  return new MonitoredConversationEntity(toListFields(c, reportCount));
}

/** End of the period: a date alone (`2026-11-30`) includes that whole day. */
function endOf(to: string): Date {
  return /^\d{4}-\d{2}-\d{2}$/.test(to) ? new Date(`${to}T23:59:59.999Z`) : new Date(to);
}
