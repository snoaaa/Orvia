import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  type OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import type { AuthenticatedUser } from '../../auth/types/authenticated-user.js';
import type { AuthConfig } from '../../config/index.js';
import { schoolsWithPermission } from '../../auth/utils/school-scope.util.js';
import {
  emitStructuredStageLog,
  getRequestId,
  getRequestLocale,
  runWithRequestContext,
  summarizeTextForLog,
} from '../../common/observability/index.js';
import { translateMessage } from '../../common/i18n/index.js';
import { PrismaService } from '../../database/prisma.service.js';
import {
  grantedDocumentIds,
  isDocumentVisibleTo,
  visibleDocumentIds,
} from '../../documents/utils/document-visibility.util.js';
import { ACTIVE_SPACE } from '../../documents/utils/active-space.util.js';
import { buildVisibilityContext, buildVisibleSpacesWhere } from '../../documents/utils/space-visibility.util.js';
import {
  RAG_SERVICE,
  RagAccessFilterService,
  RagContractError,
  type BuiltUserRagQueryContext,
  type RagAnswerResponse,
  type RagQueryRequest,
  type RagService,
} from '../../rag-client/index.js';
import { omitRollingSummary, selectRollingSummaryToStore } from '../utils/rolling-summary.util.js';
import { RagBudgetGuardService } from '../../rag-performance/services/rag-budget-guard.service.js';
import { RagPerformanceService } from '../../rag-performance/services/rag-performance.service.js';
import type {
  AskQuestionDto,
  CreateConversationDto,
  ListConversationsQueryDto,
  ListReportsQueryDto,
  ListSavedAnswersQueryDto,
  ReportAnswerDto,
  SaveAnswerDto,
  UpdateConversationDto,
} from '../dto/index.js';
import {
  AnswerReportEntity,
  ConversationDetailEntity,
  ConversationEntity,
  MessageCitationEntity,
  MessageEntity,
  MessageGenerationStatusEntity,
  MonitoredUserEntity,
  normalizeGenerationStatus,
  PaginatedAnswerReportsEntity,
  PaginatedConversationsEntity,
  PaginatedSavedAnswersEntity,
  SavedAnswerEntity,
  ShareAnswerResultEntity,
  SharedAnswerViewEntity,
} from '../entities/index.js';
import {
  ConversationMapper,
  isSourceProcessing,
  MessageMapper,
  type MessageReadOptions,
  type RawMessageReference,
} from '../mappers/index.js';
import { AnswerStreamChannel, type AnswerStreamEvent, type AnswerStreamSession } from '../utils/answer-stream.util.js';
import { signShareToken, verifyShareToken } from '../utils/share-token.util.js';

export interface CitedMessageLike {
  notEnoughEvidence?: boolean | null;
  references?: ReadonlyArray<{ documentVersion: RawMessageReference['documentVersion'] }>;
}

/** Batches per-reader citation availability across a set of messages (#127). */
/** Messages of the `error` event of a streamed answer, by contract error code (#258). */
const ANSWER_STREAM_ERRORS: Record<string, { message: string; retryable: boolean }> & {
  default: { message: string; retryable: boolean };
} = {
  RAG_TIMEOUT: { message: 'The answer took too long to generate. Please try again.', retryable: true },
  RAG_BUDGET_EXCEEDED: { message: 'The assistant has reached its limit for now. Please try again later.', retryable: true },
  RAG_MODEL_UNAVAILABLE: { message: 'The assistant is temporarily unavailable. Please try again shortly.', retryable: true },
  RAG_STORE_UNAVAILABLE: { message: 'The assistant is temporarily unavailable. Please try again shortly.', retryable: true },
  default: { message: 'The answer could not be generated. Please try again.', retryable: false },
};

export async function resolveCitationVisibilityOptions(
  prisma: Pick<Prisma.TransactionClient, 'document'>,
  actor: AuthenticatedUser,
  messages: readonly CitedMessageLike[],
): Promise<MessageReadOptions | undefined> {
  const versions = messages.flatMap((m) =>
    m.notEnoughEvidence ? [] : (m.references ?? []).map((ref) => ref.documentVersion),
  );
  const visibleIds = await visibleDocumentIds(
    prisma,
    actor,
    versions.map((v) => v.documentId),
  );
  if (visibleIds === undefined) return undefined;
  // #279: only for sources in processing, which are rare: tell "comes back soon" from "no longer yours".
  const processingIds = versions.filter(isSourceProcessing).map((v) => v.documentId);
  return {
    visibleDocumentIds: visibleIds,
    ...(processingIds.length > 0
      ? { grantedDocumentIds: await grantedDocumentIds(prisma, actor, processingIds) }
      : {}),
  };
}

export const MESSAGE_INCLUDE = {
  references: {
    orderBy: { marker: 'asc' } as Prisma.MessageReferenceOrderByWithRelationInput,
    include: {
      documentVersion: {
        select: {
          id: true,
          documentId: true,
          versionNo: true,
          status: true,
          document: {
            select: {
              title: true,
              deletedAt: true,
            },
          },
        },
      },
    },
  },
} satisfies Prisma.MessageInclude;

/** Filled by a service call that accepts a client request id: true when it returned what an earlier call created (#289). */
export interface IdempotencyOutcome {
  replayed: boolean;
}

/** MySQL duplicate key reported by Prisma (the unique index of a client request id). */
function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}

@Injectable()
export class ConversationsService implements OnModuleDestroy {
  private readonly logger = new Logger(ConversationsService.name);
  private readonly pendingResolutions = new Set<Promise<void>>();

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly configService?: ConfigService,
    @Optional() @Inject(RAG_SERVICE) private readonly ragService?: RagService,
    @Optional() private readonly ragAccessFilterService?: RagAccessFilterService,
    @Optional() private readonly ragPerformanceService?: RagPerformanceService,
    @Optional() private readonly ragBudgetGuardService?: RagBudgetGuardService,
  ) {}

  async onModuleDestroy(): Promise<void> {
    if (this.pendingResolutions.size > 0) {
      await Promise.allSettled(this.pendingResolutions);
    }
  }

  getConfiguredRagProvider(): string {
    return this.ragService?.providerName ?? 'mock';
  }

  private getShareSecret(): string {
    return (
      this.configService?.get<AuthConfig>('auth')?.jwtAccessSecret ??
      this.configService?.get<string>('JWT_ACCESS_SECRET') ??
      process.env.JWT_ACCESS_SECRET ??
      'wamdp-dev-only-secret-change-me'
    );
  }

  /**
   * Lists only the signed-in user's active conversations (#123), newest first (`updatedAt DESC, createdAt DESC, id DESC`),
   * paginated with the shared `page`/`limit` contract (`limit` capped at 100).
   */
  async findAll(actor: AuthenticatedUser, query?: ListConversationsQueryDto): Promise<PaginatedConversationsEntity> {
    const page = Math.max(1, query?.page ?? 1);
    const limit = Math.min(100, Math.max(1, query?.limit ?? 10));
    const skip = (page - 1) * limit;

    const where: Prisma.ConversationWhereInput = {
      userId: actor.id,
      deletedAt: null,
      ...(query?.spaceId ? { spaceId: query.spaceId } : {}),
      ...(query?.q ? { title: { contains: query.q } } : {}),
    };

    const [total, conversations] = await Promise.all([
      this.prisma.conversation.count({ where }),
      this.prisma.conversation.findMany({
        where,
        include: {
          space: { select: { name: true } },
          _count: { select: { messages: { where: { deletedAt: null } } } },
        },
        orderBy: [{ updatedAt: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
        skip,
        take: limit,
      }),
    ]);

    const totalPages = Math.ceil(total / limit) || 1;

    return new PaginatedConversationsEntity({
      data: conversations.map((c) => ConversationMapper.toEntity(c)),
      total,
      page,
      limit,
      totalPages,
    });
  }

  /**
   * Returns one conversation owned by `actor` with its chronological messages and citations (#123).
   * Returns 404 if the conversation does not exist, is soft-deleted, or belongs to another user (prevents IDOR enumeration).
   */
  async findById(id: string, actor: AuthenticatedUser): Promise<ConversationDetailEntity> {
    const conversation = await this.prisma.conversation.findFirst({
      where: { id, deletedAt: null },
      include: {
        space: { select: { name: true } },
        messages: {
          where: { deletedAt: null },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          include: MESSAGE_INCLUDE,
        },
      },
    });

    if (!conversation || conversation.userId !== actor.id) {
      throw new NotFoundException(`Conversation with ID ${id} not found`);
    }

    const citationOptions = await resolveCitationVisibilityOptions(this.prisma, actor, conversation.messages);
    return ConversationMapper.toDetailEntity(conversation, citationOptions);
  }

  /**
   * Returns the chronological messages and citations of a conversation owned by `actor` (#123).
   * Returns 404 if the conversation does not exist, is soft-deleted, or belongs to another user.
   */
  async findMessages(conversationId: string, actor: AuthenticatedUser): Promise<MessageEntity[]> {
    const conversation = await this.prisma.conversation.findFirst({
      where: { id: conversationId, deletedAt: null },
      select: { id: true, userId: true },
    });

    if (!conversation || conversation.userId !== actor.id) {
      throw new NotFoundException(`Conversation with ID ${conversationId} not found`);
    }

    const messages = await this.prisma.message.findMany({
      where: { conversationId, deletedAt: null },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      include: MESSAGE_INCLUDE,
    });

    const citationOptions = await resolveCitationVisibilityOptions(this.prisma, actor, messages);
    return messages.map((m) => MessageMapper.toEntity(m, citationOptions));
  }

  /**
   * Renames a conversation owned by `actor` (#124).
   * Uses a conditional `updateMany` so a concurrent soft delete wins instead of resurrecting or modifying a deleted row.
   */
  async rename(id: string, dto: UpdateConversationDto, actor: AuthenticatedUser): Promise<ConversationEntity> {
    const existing = await this.prisma.conversation.findFirst({
      where: { id, deletedAt: null },
      select: { id: true, userId: true },
    });
    if (!existing || existing.userId !== actor.id) {
      throw new NotFoundException(`Conversation with ID ${id} not found`);
    }

    const { count } = await this.prisma.conversation.updateMany({
      where: { id, userId: actor.id, deletedAt: null },
      data: { title: dto.title },
    });
    if (count === 0) {
      throw new NotFoundException(`Conversation with ID ${id} not found`);
    }

    const updated = await this.prisma.conversation.findFirst({
      where: { id, userId: actor.id, deletedAt: null },
      include: {
        space: { select: { name: true } },
        _count: { select: { messages: { where: { deletedAt: null } } } },
      },
    });
    if (!updated) {
      throw new NotFoundException(`Conversation with ID ${id} not found`);
    }

    return ConversationMapper.toEntity(updated);
  }

  /**
   * Soft-deletes a conversation owned by `actor` (#124).
   * Conditional on `deletedAt: null` so concurrent or repeated deletes return 404 cleanly.
   */
  async remove(id: string, actor: AuthenticatedUser): Promise<void> {
    const existing = await this.prisma.conversation.findFirst({
      where: { id, deletedAt: null },
      select: { id: true, userId: true },
    });
    if (!existing || existing.userId !== actor.id) {
      throw new NotFoundException(`Conversation with ID ${id} not found`);
    }

    const deletedAt = new Date();
    const { count } = await this.prisma.conversation.updateMany({
      where: { id, userId: actor.id, deletedAt: null },
      data: {
        deletedAt,
        updatedAt: deletedAt,
        rollingSummary: null,
        rollingSummaryUpdatedAt: null,
      },
    });
    if (count === 0) {
      throw new NotFoundException(`Conversation with ID ${id} not found`);
    }
  }

  /**
   * Returns the generation status of a message owned by `actor` (#122) for polling.
   * Only returns the full answer with citations once status is `done`; returns 404 for unknown,
   * soft-deleted, or another user's conversation/message.
   */
  async getMessageStatus(
    conversationId: string,
    messageId: string,
    actor: AuthenticatedUser,
  ): Promise<MessageGenerationStatusEntity> {
    const message = await this.prisma.message.findFirst({
      where: {
        id: messageId,
        conversationId,
        deletedAt: null,
        conversation: { deletedAt: null },
      },
      include: {
        conversation: { select: { userId: true } },
        ragMetric: { select: { errorCode: true } },
        ...MESSAGE_INCLUDE,
      },
    });

    if (!message || message.conversation.userId !== actor.id) {
      throw new NotFoundException(`Message with ID ${messageId} not found`);
    }

    const status = normalizeGenerationStatus(message.status);
    const ready = status === 'done';
    const citationOptions = ready
      ? await resolveCitationVisibilityOptions(this.prisma, actor, [message])
      : undefined;

    return new MessageGenerationStatusEntity({
      messageId: message.id,
      conversationId: message.conversationId,
      status,
      ready,
      modelUsed: message.modelUsed,
      errorCode: status === 'failed' ? (message.ragMetric?.errorCode ?? null) : null,
      updatedAt: message.updatedAt,
      answer: ready ? MessageMapper.toEntity(message, citationOptions) : null,
    });
  }

  /**
   * Creates (persists) a conversation owned by the authenticated user (#121).
   *
   * - The `userId` in the body must be the caller: a user can only open conversations for their own account.
   * - The space must exist, be active and be visible to the caller with the same rule as GET /documents/spaces:
   *   document managers see every space of their school; a student or staff member sees a space only when it
   *   holds at least one available document published to them. Unknown or invisible spaces answer 404.
   */
  async create(
    dto: CreateConversationDto,
    actor: AuthenticatedUser,
    outcome?: IdempotencyOutcome,
  ): Promise<ConversationEntity> {
    if (dto.userId.trim().toLowerCase() !== actor.id.toLowerCase()) {
      throw new ForbiddenException('Conversations can only be created for your own account');
    }

    // #289: the same client request id returns the conversation it already created.
    const findReplay = async (): Promise<ConversationEntity | null> => {
      if (!dto.clientRequestId) return null;
      const existing = await this.prisma.conversation.findFirst({
        where: { userId: actor.id, clientRequestId: dto.clientRequestId },
        include: { space: { select: { name: true } } },
      });
      if (!existing) return null;
      if (outcome) outcome.replayed = true;
      return ConversationMapper.toEntity(existing);
    };
    const replayed = await findReplay();
    if (replayed) return replayed;

    const visibility = buildVisibilityContext(actor);
    const space = await this.prisma.space.findFirst({
      where: {
        AND: [ACTIVE_SPACE, { id: dto.spaceId.trim() }, buildVisibleSpacesWhere(visibility)],
      },
      select: { id: true, name: true },
    });
    if (!space) {
      throw new NotFoundException(`Space with ID ${dto.spaceId} not found`);
    }

    try {
      const created = await this.prisma.conversation.create({
        data: {
          id: randomUUID(),
          userId: actor.id,
          spaceId: space.id,
          title: dto.title.trim(),
          clientRequestId: dto.clientRequestId ?? null,
        },
        include: { space: { select: { name: true } } },
      });
      return ConversationMapper.toEntity(created);
    } catch (err) {
      // Two identical requests at the same time: the unique index let only one through.
      if (dto.clientRequestId && isUniqueViolation(err)) {
        const raced = await findReplay();
        if (raced) return raced;
      }
      throw err;
    }
  }

  /**
   * Asks a question in one of the caller's conversations (#119, #121): stores the question and a pending
   * assistant message, then resolves the answer in the background (retrieval on the caller's authorized
   * spaces with the server-side access filter; the answer, citations, passages, model and parameters are
   * persisted). Poll `GET /conversations/:id/messages/:messageId/status` (#122) until done/failed.
   * 404 for an unknown or deleted conversation, or someone else's.
   */
  async askQuestion(
    conversationId: string,
    dto: AskQuestionDto,
    actor: AuthenticatedUser,
    outcome?: IdempotencyOutcome,
  ): Promise<MessageEntity> {
    const startedAt = performance.now();
    const requestId = getRequestId();
    const fingerprint = summarizeTextForLog(dto.question);

    const conversation = await this.prisma.conversation.findFirst({
      where: { id: conversationId, userId: actor.id, deletedAt: null },
      select: { id: true },
    });
    if (!conversation) {
      emitStructuredStageLog(this.logger, {
        stage: 'question_ask',
        durationMs: performance.now() - startedAt,
        result: 'rejected',
        requestId,
        level: 'warn',
        message: 'Conversation lookup failed for question',
        meta: {
          conversationId,
          questionSha256: fingerprint.sha256,
          questionLength: fingerprint.length,
        },
      });
      throw new NotFoundException(`Conversation with ID ${conversationId} not found`);
    }

    // #289: the same client request id returns the answer already created for it, without a second question.
    const findReplay = async (): Promise<MessageEntity | null> => {
      if (!dto.clientRequestId) return null;
      const existing = await this.prisma.message.findFirst({
        where: { conversationId: conversation.id, clientRequestId: dto.clientRequestId },
        select: { id: true },
      });
      if (!existing) return null;
      if (outcome) outcome.replayed = true;
      return MessageMapper.pendingAnswer(existing.id, conversation.id);
    };
    const replayed = await findReplay();
    if (replayed) return replayed;

    const assistantMessageId = randomUUID();
    let exchange: { userMessageId: string } | null = null;
    try {
      exchange = await this.insertPendingExchange(
        conversation.id,
        dto.question,
        assistantMessageId,
        dto.clientRequestId,
      );
    } catch (err) {
      // Two identical requests at the same time: the unique index let only one through.
      if (dto.clientRequestId && isUniqueViolation(err)) {
        const raced = await findReplay();
        if (raced) return raced;
      }
      throw err;
    }

    if (exchange) {
      this.schedulePendingResolution({
        conversationId: conversation.id,
        userMessageId: exchange.userMessageId,
        assistantMessageId,
        dto,
        actor,
        requestId: requestId ?? randomUUID(),
      });
    }

    const pending = MessageMapper.pendingAnswer(assistantMessageId, conversation.id);
    emitStructuredStageLog(this.logger, {
      stage: 'question_ask',
      durationMs: performance.now() - startedAt,
      result: 'ok',
      requestId,
      message: 'Accepted question and initialized pending answer',
      meta: {
        conversationId: conversation.id,
        messageId: pending.id,
        spaceCount: dto.spaceIds?.length ?? 0,
        questionSha256: fingerprint.sha256,
        questionLength: fingerprint.length,
      },
    });
    return pending;
  }

  /**
   * Stores the question and its pending answer (the same two rows `askQuestion` creates). Returns null when the
   * database layer cannot persist messages (some unit-test doubles), in which case nothing is created.
   */
  private async insertPendingExchange(
    conversationId: string,
    question: string,
    assistantMessageId: string,
    clientRequestId?: string | null,
  ): Promise<{ userMessageId: string } | null> {
    if (typeof this.prisma.message?.create !== 'function') return null;
    const userMessageId = randomUUID();
    const userNow = new Date();
    const assistantNow = new Date(userNow.getTime() + 1);
    await this.prisma.message.createMany({
      data: [
        {
          id: userMessageId,
          conversationId,
          role: 'user',
          content: question.trim(),
          modelUsed: 'default',
          status: 'done',
          notEnoughEvidence: false,
          createdAt: userNow,
          updatedAt: userNow,
        },
        {
          id: assistantMessageId,
          conversationId,
          role: 'assistant',
          content: '',
          modelUsed: 'default',
          status: 'pending',
          notEnoughEvidence: false,
          clientRequestId: clientRequestId ?? null,
          createdAt: assistantNow,
          updatedAt: assistantNow,
        },
      ],
    });
    return { userMessageId };
  }

  /**
   * Same as `askQuestion` (#119, #121), but the answer is relayed as it is generated (#258): the returned session
   * yields `delta` events, then `final` (the message exactly as `GET .../status` returns it) or `error`.
   *
   * The generation runs detached from the caller, exactly like the polling flow: it is stored when it completes
   * (or marked failed) whether or not anyone is still listening, so `session.detach()` on a dropped connection never
   * loses the answer. Repeating the same `clientRequestId` replays the existing exchange (#289) instead of storing
   * a second question. 404 for an unknown or deleted conversation, or someone else's, before anything is stored.
   */
  async askQuestionStream(conversationId: string, dto: AskQuestionDto, actor: AuthenticatedUser): Promise<AnswerStreamSession> {
    const conversation = await this.prisma.conversation.findFirst({
      where: { id: conversationId, userId: actor.id, deletedAt: null },
      select: { id: true },
    });
    if (!conversation) {
      throw new NotFoundException(`Conversation with ID ${conversationId} not found`);
    }

    const requestId = getRequestId() ?? randomUUID();
    const findStreamReplay = async (): Promise<AnswerStreamSession | null> => {
      if (!dto.clientRequestId || typeof this.prisma.message?.findFirst !== 'function') return null;
      const existing = await this.prisma.message.findFirst({
        where: { conversationId: conversation.id, clientRequestId: dto.clientRequestId },
        select: { id: true, createdAt: true },
      });
      if (!existing) return null;
      const priorUser = await this.prisma.message.findFirst({
        where: {
          conversationId: conversation.id,
          role: 'user',
          deletedAt: null,
          createdAt: { lte: existing.createdAt },
        },
        orderBy: { createdAt: 'desc' },
        select: { id: true },
      });
      const replayChannel = new AnswerStreamChannel();
      this.pumpReplayedAnswerStream({
        channel: replayChannel,
        conversationId: conversation.id,
        assistantMessageId: existing.id,
        actor,
        requestId,
      });
      return {
        conversationId: conversation.id,
        messageId: existing.id,
        userMessageId: priorUser?.id ?? '',
        events: replayChannel,
        detach: () => replayChannel.detach(),
      };
    };

    const replayed = await findStreamReplay();
    if (replayed) return replayed;

    const assistantMessageId = randomUUID();
    let exchange: { userMessageId: string } | null = null;
    try {
      exchange = await this.insertPendingExchange(
        conversation.id,
        dto.question,
        assistantMessageId,
        dto.clientRequestId,
      );
    } catch (err) {
      if (dto.clientRequestId && isUniqueViolation(err)) {
        const raced = await findStreamReplay();
        if (raced) return raced;
      }
      throw err;
    }
    if (!exchange) {
      throw new BadRequestException('Answers cannot be streamed: messages cannot be stored');
    }

    const channel = new AnswerStreamChannel();
    this.schedulePendingResolution({
      conversationId: conversation.id,
      userMessageId: exchange.userMessageId,
      assistantMessageId,
      dto,
      actor,
      requestId,
      stream: channel,
    });
    return {
      conversationId: conversation.id,
      messageId: assistantMessageId,
      userMessageId: exchange.userMessageId,
      events: channel,
      detach: () => channel.detach(),
    };
  }

  private pumpReplayedAnswerStream(params: {
    channel: AnswerStreamChannel;
    conversationId: string;
    assistantMessageId: string;
    actor: AuthenticatedUser;
    requestId: string;
  }): void {
    const task = runWithRequestContext(params.requestId, async () => {
      const deadline = Date.now() + 5 * 60_000;
      try {
        while (!params.channel.isDetached) {
          const status = await this.getMessageStatus(params.conversationId, params.assistantMessageId, params.actor);
          if (status.status === 'done' && status.answer) {
            if (status.answer.content) {
              params.channel.push({ type: 'delta', index: 0, text: status.answer.content });
            }
            params.channel.push({ type: 'final', message: status.answer, replacedText: false });
            return;
          }
          if (status.status === 'failed') {
            const code = status.errorCode ?? 'RAG_INTERNAL_ERROR';
            const known = ANSWER_STREAM_ERRORS[code] ?? ANSWER_STREAM_ERRORS.default;
            params.channel.push({ type: 'error', code, message: translateMessage(known.message, getRequestLocale()), retryable: known.retryable });
            return;
          }
          if (Date.now() >= deadline) {
            const known = ANSWER_STREAM_ERRORS.RAG_TIMEOUT;
            params.channel.push({ type: 'error', code: 'RAG_TIMEOUT', message: translateMessage(known.message, getRequestLocale()), retryable: known.retryable });
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      } catch (err) {
        params.channel.push(this.toAnswerStreamError(err));
      } finally {
        params.channel.close();
      }
    }).finally(() => {
      this.pendingResolutions.delete(task);
    });
    this.pendingResolutions.add(task);
  }

  private schedulePendingResolution(params: {
    conversationId: string;
    userMessageId: string;
    assistantMessageId: string;
    dto: AskQuestionDto;
    actor: AuthenticatedUser;
    requestId: string;
    /** When set, the answer is also relayed to this channel as it is generated (#258). */
    stream?: AnswerStreamChannel;
  }): void {
    const task = runWithRequestContext(params.requestId, async () => {
      const streamed: string[] = [];
      try {
        await this.queryRagWithUserContext(params.conversationId, params.dto, params.actor, {
          messageId: params.assistantMessageId,
          existingAssistantMessageId: params.assistantMessageId,
          excludeMessageIds: [params.userMessageId, params.assistantMessageId],
          onDelta: params.stream
            ? (index, text) => {
                streamed.push(text);
                params.stream?.push({ type: 'delta', index, text });
              }
            : undefined,
        });
        if (params.stream) {
          await this.finishAnswerStream(params.stream, params.conversationId, params.assistantMessageId, params.actor, streamed);
        }
      } catch (err) {
        params.stream?.push(this.toAnswerStreamError(err));
        if (!this.isBenignTeardownError(err)) {
          this.logger.warn(
            `Background RAG resolution failed for message ${params.assistantMessageId}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      } finally {
        params.stream?.close();
      }
    }).finally(() => {
      this.pendingResolutions.delete(task);
    });
    this.pendingResolutions.add(task);
  }

  /**
   * Last event of a streamed answer (#258): the stored message, read the way `GET .../status` reads it, so the
   * client ends up with exactly what polling would return. A reply produced without streaming (a refusal, a
   * budget notice, a fallback provider) is sent as one delta first.
   */
  private async finishAnswerStream(
    channel: AnswerStreamChannel,
    conversationId: string,
    messageId: string,
    actor: AuthenticatedUser,
    streamed: readonly string[],
  ): Promise<void> {
    if (channel.isDetached) return;
    const status = await this.getMessageStatus(conversationId, messageId, actor);
    const message = status.answer;
    if (status.status !== 'done' || !message) {
      const code = status.errorCode ?? 'RAG_INTERNAL_ERROR';
      const known = ANSWER_STREAM_ERRORS[code] ?? ANSWER_STREAM_ERRORS.default;
      channel.push({ type: 'error', code, message: translateMessage(known.message, getRequestLocale()), retryable: known.retryable });
      return;
    }
    if (streamed.length === 0 && message.content) {
      channel.push({ type: 'delta', index: 0, text: message.content });
    }
    channel.push({
      type: 'final',
      message,
      replacedText: streamed.length > 0 && streamed.join('') !== message.content,
    });
  }

  /** What the client is told when the answer fails: a stable code and a safe sentence, never the upstream text. */
  private toAnswerStreamError(err: unknown): Extract<AnswerStreamEvent, { type: 'error' }> {
    const code = err instanceof RagContractError ? err.errorCode : 'RAG_INTERNAL_ERROR';
    const known = ANSWER_STREAM_ERRORS[code] ?? ANSWER_STREAM_ERRORS.default;
    return {
      type: 'error',
      code,
      message: translateMessage(known.message, getRequestLocale()),
      retryable: err instanceof RagContractError ? err.retryable : known.retryable,
    };
  }

  /**
   * Runs the streamed RAG query and hands every delta to `onDelta` (a failing callback never stops the generation).
   * Returns the verified final answer. Providers without `queryStream` fall back to the JSON query.
   */
  private async queryRagStreaming(
    request: RagQueryRequest,
    onDelta: (index: number, text: string) => void,
  ): Promise<RagAnswerResponse> {
    const ragService = this.ragService!;
    if (!ragService.queryStream) return ragService.query(request);
    for await (const event of ragService.queryStream(request)) {
      if (event.type === 'delta') {
        try {
          onDelta(event.index, event.delta);
        } catch {
          // The relay is best effort; the answer is still generated and stored.
        }
      } else {
        return event.answer;
      }
    }
    throw new RagContractError({
      errorCode: 'RAG_INTERNAL_ERROR',
      message: 'RAG stream ended before the final event',
      requestId: request.requestId ?? null,
      retryable: true,
    });
  }

  private isBenignTeardownError(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;
    const code = (err as { code?: unknown }).code;
    return code === 'P2003' || code === 'P2025';
  }

  private async loadRecentPreferredDocumentIds(conversationId: string): Promise<string[]> {
    if (typeof this.prisma.messageReference?.findMany !== 'function') {
      return [];
    }
    const rows = await this.prisma.messageReference.findMany({
      where: {
        message: {
          conversationId,
          role: 'assistant',
          deletedAt: null,
          notEnoughEvidence: false,
        },
      },
      orderBy: [{ createdAt: 'desc' }, { marker: 'asc' }],
      take: 20,
      select: { documentVersion: { select: { documentId: true } } },
    });
    return [...new Set(rows.map((r) => r.documentVersion.documentId.trim().toLowerCase()))].slice(0, 10);
  }

  private async persistCompletedAssistantMessage(params: {
    messageId: string;
    answer: RagAnswerResponse;
    accessFilter: BuiltUserRagQueryContext['accessFilter'];
  }): Promise<void> {
    if (typeof this.prisma.message?.update !== 'function') return;

    const citations = params.answer.notEnoughEvidence ? [] : params.answer.citations;
    let validVersionIds = new Set<string>();
    if (citations.length > 0 && typeof this.prisma.documentVersion?.findMany === 'function') {
      const requestedVersionIds = [...new Set(citations.map((c) => c.versionId))];
      const existingVersions = await this.prisma.documentVersion.findMany({
        where: { id: { in: requestedVersionIds } },
        select: { id: true },
      });
      validVersionIds = new Set(existingVersions.map((v) => v.id));
    }

    const persistableCitations = citations.filter((c) => validVersionIds.has(c.versionId));
    const passages = params.answer.retrievedPassages ?? [];

    if (persistableCitations.length > 0 && typeof this.prisma.messageReference?.createMany === 'function') {
      await this.prisma.messageReference.createMany({
        skipDuplicates: true,
        data: persistableCitations.map((c) => ({
          id: c.id || randomUUID(),
          messageId: params.messageId,
          documentVersionId: c.versionId,
          marker: c.marker,
          pageOrImageId: c.pageOrImageId,
          excerpt: c.excerpt,
          coordinates: c.zone ? JSON.stringify(c.zone) : null,
        })),
      });
    }

    if (passages.length > 0 && typeof this.prisma.retrievedPassage?.createMany === 'function') {
      await this.prisma.retrievedPassage.createMany({
        data: passages.map((p) => ({
          id: randomUUID(),
          messageId: params.messageId,
          chunkId: p.chunkId,
          score: p.score,
        })),
      });
    }

    // Last: whoever polls the status must find the sources as soon as the answer is done.
    await this.prisma.message.update({
      where: { id: params.messageId },
      data: {
        status: params.answer.status,
        content: params.answer.content,
        modelUsed: params.answer.modelUsed,
        notEnoughEvidence: params.answer.notEnoughEvidence,
        // The rolling summary lives on the conversation (#251); it is never saved in the message parameters.
        parameters: params.answer.parameters
          ? (omitRollingSummary(params.answer.parameters) as Prisma.InputJsonValue)
          : Prisma.JsonNull,
        authSnapshot: params.accessFilter as unknown as Prisma.InputJsonValue,
      },
    });

    if (typeof this.prisma.conversation?.updateMany === 'function') {
      await this.prisma.conversation.updateMany({
        where: { id: params.answer.conversationId, deletedAt: null },
        data: { updatedAt: new Date() },
      });
    }
  }

  /**
   * Keeps the summary the RAG service refreshed for this conversation (#251). It never fails the answer: the answer
   * is already saved, and a problem here only means the previous summary stays. The text is never logged.
   */
  private async storeRollingSummary(
    conversationId: string,
    answer: RagAnswerResponse,
    sentSummary: string | null | undefined,
  ): Promise<void> {
    try {
      const summary = selectRollingSummaryToStore(answer.parameters, sentSummary);
      if (!summary || typeof this.prisma.conversation?.updateMany !== 'function') return;
      await this.prisma.conversation.updateMany({
        where: { id: conversationId, deletedAt: null },
        data: { rollingSummary: summary, rollingSummaryUpdatedAt: new Date() },
      });
    } catch (err) {
      this.logger.warn(
        `Could not store the rolling summary of conversation ${conversationId}: ${err instanceof Error ? err.name : 'error'}`,
      );
    }
  }

  private async persistFailedAssistantMessage(
    messageId: string,
    accessFilter: BuiltUserRagQueryContext['accessFilter'] | null,
  ): Promise<void> {
    if (typeof this.prisma.message?.update !== 'function') return;
    await this.prisma.message.update({
      where: { id: messageId },
      data: {
        status: 'failed',
        content: '',
        ...(accessFilter ? { authSnapshot: accessFilter as unknown as Prisma.InputJsonValue } : {}),
      },
    });
  }

  private async persistAndRecordCompletedAnswer(params: {
    messageId: string;
    answer: RagAnswerResponse;
    accessFilter: BuiltUserRagQueryContext['accessFilter'];
    elapsedMs: number;
    canPersistMessages: boolean;
    canPersistMetrics: boolean;
    errorCode?: string | null;
  }): Promise<void> {
    if (!params.canPersistMessages) return;
    // Persist the metric row before flipping message.status to `done` so pollers reading `done` see metrics immediately.
    if (this.ragPerformanceService && params.canPersistMetrics) {
      await this.ragPerformanceService.recordFromRagAnswer({
        messageId: params.messageId,
        answer: params.answer,
        fallbackLatencyMs: params.elapsedMs,
        errorCode: params.errorCode,
      });
    }
    await this.persistCompletedAssistantMessage({
      messageId: params.messageId,
      answer: params.answer,
      accessFilter: params.accessFilter,
    });
  }

  /**
   * Builds a strictly server-side RAG query context for `actor` inside one owned conversation (#219).
   * Enforces conversation ownership (404 otherwise), resolves active/published/visible spaces, schools,
   * roles, and groups via `RagAccessFilterService`, and attaches conversation language, turns, and summary.
   */
  async prepareRagQueryContext(
    conversationId: string,
    dto: AskQuestionDto,
    actor: AuthenticatedUser,
    options?: {
      messageId?: string;
      excludeMessageIds?: readonly string[];
      trace?: boolean;
      preferredDocumentIds?: readonly string[];
    },
  ): Promise<BuiltUserRagQueryContext> {
    const { context } = await this.prepareRagQueryContextWithSchool(conversationId, dto, actor, options);
    return context;
  }

  private async prepareRagQueryContextWithSchool(
    conversationId: string,
    dto: AskQuestionDto,
    actor: AuthenticatedUser,
    options?: {
      messageId?: string;
      excludeMessageIds?: readonly string[];
      trace?: boolean;
      preferredDocumentIds?: readonly string[];
    },
  ): Promise<{ context: BuiltUserRagQueryContext; schoolId: string | null }> {
    const conversation = await this.prisma.conversation.findFirst({
      where: { id: conversationId, userId: actor.id, deletedAt: null },
      select: {
        id: true,
        spaceId: true,
        rollingSummary: true,
        space: { select: { language: true, schoolId: true } },
      },
    });
    if (!conversation) {
      throw new NotFoundException(`Conversation with ID ${conversationId} not found`);
    }

    const preferredDocs =
      options?.preferredDocumentIds && options.preferredDocumentIds.length > 0
        ? options.preferredDocumentIds
        : await this.loadRecentPreferredDocumentIds(conversation.id);

    const filterService = this.ragAccessFilterService ?? new RagAccessFilterService(this.prisma);
    const context = await filterService.buildUserQueryContext({
      actor,
      conversationId: conversation.id,
      conversationSpaceId: conversation.spaceId,
      messageId: options?.messageId ?? randomUUID(),
      question: dto.question,
      requestedSpaceIds: dto.spaceIds,
      requestId: getRequestId(),
      preferredDocumentIds: preferredDocs,
      userLanguage: getRequestLocale(),
      fallbackLanguage: conversation.space?.language === 'en' ? 'en' : 'fr',
      excludeMessageIds: options?.excludeMessageIds,
      trace: options?.trace,
      // #251: the summary kept from the previous answers; it wins over the rough one built from older turns.
      rollingSummary: conversation.rollingSummary,
    });
    const schoolId =
      conversation.space?.schoolId ?? context.accessFilter.schoolIds[0] ?? actor.schoolId ?? actor.schoolIds[0] ?? null;
    return { context, schoolId };
  }

  /**
   * Executes a server-scoped RAG query (#219, #264, #265):
   * - Never lets client body widen school/role/group/space scope.
   * - Short-circuits immediately with an empty-access refusal and ZERO RAG retrieval calls if empty filter.
   * - Enforces per-user, per-school, and global daily spend limits before invoking primary/fallback RAG.
   * - Persists the message, verified citations, retrieved passages, and real RAG metric row (including failures).
   */
  async queryRagWithUserContext(
    conversationId: string,
    dto: AskQuestionDto,
    actor: AuthenticatedUser,
    options?: {
      messageId?: string;
      excludeMessageIds?: readonly string[];
      trace?: boolean;
      preferredDocumentIds?: readonly string[];
      existingAssistantMessageId?: string;
      /** Relays the answer as it is generated (#258); what is stored is the same as without it. */
      onDelta?: (index: number, text: string) => void;
    },
  ): Promise<{ context: BuiltUserRagQueryContext; answer: RagAnswerResponse }> {
    const resolvedMessageId = options?.existingAssistantMessageId ?? options?.messageId ?? randomUUID();
    const canPersistMessages =
      typeof this.prisma.message?.create === 'function' && typeof this.prisma.message?.update === 'function';
    let context: BuiltUserRagQueryContext;
    let schoolId: string | null;
    try {
      ({ context, schoolId } = await this.prepareRagQueryContextWithSchool(conversationId, dto, actor, {
        ...options,
        messageId: resolvedMessageId,
      }));
    } catch (err) {
      if (canPersistMessages && options?.existingAssistantMessageId) {
        await this.persistFailedAssistantMessage(resolvedMessageId, null).catch(() => undefined);
      }
      throw err;
    }
    const filterService = this.ragAccessFilterService ?? new RagAccessFilterService(this.prisma);
    let createdUserMessageId: string | null = null;

    if (canPersistMessages) {
      if (options?.existingAssistantMessageId) {
        await this.prisma.message.update({
          where: { id: resolvedMessageId },
          data: { status: 'generating' },
        });
      } else {
        createdUserMessageId = randomUUID();
        const now = new Date();
        const assistantAt = new Date(now.getTime() + 1);
        await this.prisma.message.createMany({
          data: [
            {
              id: createdUserMessageId,
              conversationId,
              role: 'user',
              content: dto.question.trim(),
              modelUsed: 'default',
              status: 'done',
              notEnoughEvidence: false,
              createdAt: now,
              updatedAt: now,
            },
            {
              id: resolvedMessageId,
              conversationId,
              role: 'assistant',
              content: '',
              modelUsed: 'default',
              status: 'generating',
              notEnoughEvidence: false,
              createdAt: assistantAt,
              updatedAt: assistantAt,
            },
          ],
        });
      }
    }

    const execStartedAt = performance.now();
    const canPersistMetrics = typeof this.prisma.ragRequestMetric?.upsert === 'function';

    if (!context.hasAccess || !context.queryRequest) {
      const emptyAnswer = filterService.createEmptyAccessResponse(context, conversationId, resolvedMessageId);
      await this.persistAndRecordCompletedAnswer({
        messageId: resolvedMessageId,
        answer: emptyAnswer,
        accessFilter: context.accessFilter,
        elapsedMs: performance.now() - execStartedAt,
        canPersistMessages,
        canPersistMetrics,
      });
      return { context, answer: emptyAnswer };
    }

    let useFallbackProvider = false;
    if (this.ragBudgetGuardService) {
      const excludeIds = [
        ...(options?.excludeMessageIds ?? []),
        ...(createdUserMessageId ? [createdUserMessageId] : []),
        resolvedMessageId,
      ];
      let guardDecision: Awaited<ReturnType<RagBudgetGuardService['evaluateBeforeQuery']>>;
      try {
        guardDecision = await this.ragBudgetGuardService.evaluateBeforeQuery({
          userId: actor.id,
          schoolId,
          conversationId,
          messageId: resolvedMessageId,
          language: context.language,
          requestId: context.requestId,
          contractVersion: context.queryRequest.contractVersion,
          excludeMessageIds: excludeIds,
        });
      } catch (err) {
        if (canPersistMessages) {
          if (this.ragPerformanceService && canPersistMetrics) {
            await this.ragPerformanceService
              .recordFailure({
                messageId: resolvedMessageId,
                error: err,
                latencyTotalMs: performance.now() - execStartedAt,
                requestId: context.requestId,
              })
              .catch(() => undefined);
          }
          await this.persistFailedAssistantMessage(resolvedMessageId, context.accessFilter).catch(() => undefined);
        }
        throw err;
      }
      if (guardDecision.decision === 'block' && guardDecision.blockedAnswer) {
        await this.persistAndRecordCompletedAnswer({
          messageId: resolvedMessageId,
          answer: guardDecision.blockedAnswer,
          accessFilter: context.accessFilter,
          elapsedMs: performance.now() - execStartedAt,
          canPersistMessages,
          canPersistMetrics,
          errorCode: 'RAG_BUDGET_EXCEEDED',
        });
        return { context, answer: guardDecision.blockedAnswer };
      }
      if (guardDecision.decision === 'fallback') {
        useFallbackProvider = true;
      }
    }

    if (useFallbackProvider && this.ragBudgetGuardService) {
      try {
        const rawFallback = await this.ragBudgetGuardService.executeFallbackQuery(context.queryRequest);
        const fallbackAnswer = await filterService.withholdRevokedSources(
          actor,
          context,
          rawFallback.id === resolvedMessageId ? rawFallback : { ...rawFallback, id: resolvedMessageId },
        );
        if (canPersistMessages) {
          await this.storeRollingSummary(conversationId, fallbackAnswer, context.queryRequest.rollingSummary);
        }
        await this.persistAndRecordCompletedAnswer({
          messageId: resolvedMessageId,
          answer: fallbackAnswer,
          accessFilter: context.accessFilter,
          elapsedMs: performance.now() - execStartedAt,
          canPersistMessages,
          canPersistMetrics,
        });
        return { context, answer: fallbackAnswer };
      } catch (fallbackErr) {
        this.logger.warn(
          `Fallback RAG provider failed after daily budget cap (${
            fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)
          }); returning friendly limit notice`,
        );
        const friendlyAnswer = this.ragBudgetGuardService.buildFriendlyLimitAnswer({
          limitScope: 'global_budget',
          language: context.language,
          conversationId,
          messageId: resolvedMessageId,
          requestId: context.requestId,
          contractVersion: context.queryRequest.contractVersion,
          fallbackAttempted: true,
          fallbackFailed: true,
        });
        await this.persistAndRecordCompletedAnswer({
          messageId: resolvedMessageId,
          answer: friendlyAnswer,
          accessFilter: context.accessFilter,
          elapsedMs: performance.now() - execStartedAt,
          canPersistMessages,
          canPersistMetrics,
          errorCode: 'RAG_BUDGET_EXCEEDED',
        });
        return { context, answer: friendlyAnswer };
      }
    }

    if (!this.ragService) {
      const configErr = new BadRequestException('RAG_SERVICE is not configured on ConversationsService');
      const elapsedMs = performance.now() - execStartedAt;
      if (canPersistMessages) {
        if (this.ragPerformanceService && canPersistMetrics) {
          await this.ragPerformanceService.recordFailure({
            messageId: resolvedMessageId,
            error: configErr,
            latencyTotalMs: elapsedMs,
            requestId: context.requestId,
          });
        }
        await this.persistFailedAssistantMessage(resolvedMessageId, context.accessFilter);
      }
      throw configErr;
    }

    try {
      const rawAnswer = options?.onDelta
        ? await this.queryRagStreaming(context.queryRequest, options.onDelta)
        : await this.ragService.query(context.queryRequest);
      const answer = await filterService.withholdRevokedSources(
        actor,
        context,
        rawAnswer.id === resolvedMessageId ? rawAnswer : { ...rawAnswer, id: resolvedMessageId },
      );
      // Before the answer is flipped to done, so a question asked right after reading it sees the new summary.
      if (canPersistMessages) {
        await this.storeRollingSummary(conversationId, answer, context.queryRequest.rollingSummary);
      }
      await this.persistAndRecordCompletedAnswer({
        messageId: resolvedMessageId,
        answer,
        accessFilter: context.accessFilter,
        elapsedMs: performance.now() - execStartedAt,
        canPersistMessages,
        canPersistMetrics,
      });
      return { context, answer };
    } catch (err) {
      const elapsedMs = performance.now() - execStartedAt;
      if (canPersistMessages) {
        if (this.ragPerformanceService && canPersistMetrics) {
          await this.ragPerformanceService
            .recordFailure({
              messageId: resolvedMessageId,
              error: err,
              latencyTotalMs: elapsedMs,
              requestId: context.requestId,
            })
            .catch(() => undefined);
        }
        await this.persistFailedAssistantMessage(resolvedMessageId, context.accessFilter).catch(() => undefined);
      }
      throw err;
    }
  }

  /**
   * Bookmarks a completed assistant answer owned by `actor` (#125). Idempotent if already saved.
   */
  async saveAnswer(dto: SaveAnswerDto, actor: AuthenticatedUser): Promise<SavedAnswerEntity> {
    const message = await this.prisma.message.findFirst({
      where: { id: dto.messageId, deletedAt: null, conversation: { deletedAt: null } },
      include: {
        conversation: { select: { id: true, userId: true, title: true } },
        ...MESSAGE_INCLUDE,
      },
    });
    if (!message || message.conversation.userId !== actor.id) {
      throw new NotFoundException(`Message with ID ${dto.messageId} not found`);
    }
    if (message.role !== 'assistant' || normalizeGenerationStatus(message.status) !== 'done') {
      throw new BadRequestException('Only completed assistant answers can be saved');
    }

    const existing = await this.prisma.savedAnswer.findFirst({
      where: { userId: actor.id, messageId: dto.messageId },
    });
    const record =
      existing ??
      (await this.prisma.savedAnswer.create({
        data: { userId: actor.id, messageId: dto.messageId },
      }));

    const citationOptions = await resolveCitationVisibilityOptions(this.prisma, actor, [message]);
    return new SavedAnswerEntity({
      id: record.id,
      userId: record.userId,
      messageId: record.messageId,
      conversationId: message.conversation.id,
      conversationTitle: message.conversation.title,
      message: MessageMapper.toEntity(message, citationOptions),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    });
  }

  /** Lists the caller's saved answers, newest first (#125). */
  async findSavedAnswers(
    actor: AuthenticatedUser,
    query?: ListSavedAnswersQueryDto,
  ): Promise<PaginatedSavedAnswersEntity> {
    const page = Math.max(1, query?.page ?? 1);
    const limit = Math.min(100, Math.max(1, query?.limit ?? 10));
    const skip = (page - 1) * limit;

    const where: Prisma.SavedAnswerWhereInput = {
      userId: actor.id,
      message: { deletedAt: null, conversation: { deletedAt: null } },
    };

    const [total, items] = await Promise.all([
      this.prisma.savedAnswer.count({ where }),
      this.prisma.savedAnswer.findMany({
        where,
        include: {
          message: {
            include: {
              conversation: { select: { id: true, title: true } },
              ...MESSAGE_INCLUDE,
            },
          },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip,
        take: limit,
      }),
    ]);

    const citationOptions = await resolveCitationVisibilityOptions(
      this.prisma,
      actor,
      items.map((item) => item.message),
    );

    return new PaginatedSavedAnswersEntity({
      data: items.map(
        (item) =>
          new SavedAnswerEntity({
            id: item.id,
            userId: item.userId,
            messageId: item.messageId,
            conversationId: item.message.conversation.id,
            conversationTitle: item.message.conversation.title,
            message: MessageMapper.toEntity(item.message, citationOptions),
            createdAt: item.createdAt,
            updatedAt: item.updatedAt,
          }),
      ),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit) || 1,
    });
  }

  /** Removes a saved answer owned by `actor` (#125). */
  async removeSavedAnswer(id: string, actor: AuthenticatedUser): Promise<void> {
    const { count } = await this.prisma.savedAnswer.deleteMany({
      where: { id, userId: actor.id },
    });
    if (count === 0) {
      throw new NotFoundException(`Saved answer with ID ${id} not found`);
    }
  }

  /** Generates a signed share link and text for a completed assistant answer owned by `actor` (#125). */
  async createShareLink(
    conversationId: string,
    messageId: string,
    actor: AuthenticatedUser,
  ): Promise<ShareAnswerResultEntity> {
    const message = await this.prisma.message.findFirst({
      where: { id: messageId, conversationId, deletedAt: null, conversation: { deletedAt: null } },
      include: { conversation: { select: { userId: true } } },
    });
    if (!message || message.conversation.userId !== actor.id) {
      throw new NotFoundException(`Message with ID ${messageId} not found`);
    }
    if (message.role !== 'assistant' || normalizeGenerationStatus(message.status) !== 'done') {
      throw new BadRequestException('Only completed assistant answers can be shared');
    }

    const { token, expiresAt } = signShareToken(
      { messageId, conversationId, sharedBy: actor.id },
      this.getShareSecret(),
    );
    const sharePath = `/conversations/shared/${token}`;
    const shareText = `${message.content}\n\nLink: ${sharePath}`;

    return new ShareAnswerResultEntity({
      messageId,
      shareToken: token,
      sharePath,
      shareText,
      expiresAt,
    });
  }

  /**
   * Resolves a shared answer for `receiver` (#125), stripping any citation whose source document
   * the receiver is not permitted to see (via `isDocumentVisibleTo`).
   */
  async getSharedAnswer(token: string, receiver: AuthenticatedUser): Promise<SharedAnswerViewEntity> {
    const payload = verifyShareToken(token, this.getShareSecret());
    if (!payload) {
      throw new NotFoundException('Shared answer not found or expired');
    }

    const message = await this.prisma.message.findFirst({
      where: {
        id: payload.mid,
        conversationId: payload.cid,
        deletedAt: null,
        conversation: { deletedAt: null },
      },
      include: MESSAGE_INCLUDE,
    });
    if (!message) {
      throw new NotFoundException('Shared answer not found or expired');
    }

    const visibilityCache = new Map<string, boolean>();
    const citations: MessageCitationEntity[] = [];
    let redactedCitationsCount = 0;

    // A "not enough evidence" answer has no sources: nothing to show, nothing hidden.
    const references = message.notEnoughEvidence ? [] : message.references;
    for (const ref of references) {
      const docId = ref.documentVersion.documentId;
      let visible = visibilityCache.get(docId);
      if (visible === undefined) {
        visible = await isDocumentVisibleTo(this.prisma, receiver, docId);
        visibilityCache.set(docId, visible);
      }
      if (visible) {
        citations.push(MessageMapper.toCitationEntity(ref));
      } else {
        redactedCitationsCount++;
      }
    }

    return new SharedAnswerViewEntity({
      messageId: message.id,
      content: message.content,
      modelUsed: message.modelUsed,
      notEnoughEvidence: message.notEnoughEvidence,
      citations,
      redactedCitationsCount,
      createdAt: message.createdAt,
    });
  }

  /** Submits a moderation/accuracy report on an assistant answer owned by `actor` (#125). */
  async reportAnswer(dto: ReportAnswerDto, actor: AuthenticatedUser): Promise<AnswerReportEntity> {
    const message = await this.prisma.message.findFirst({
      where: { id: dto.messageId, deletedAt: null, conversation: { deletedAt: null } },
      include: {
        conversation: {
          select: {
            id: true,
            userId: true,
            space: { select: { schoolId: true } },
          },
        },
      },
    });
    if (!message || message.conversation.userId !== actor.id) {
      throw new NotFoundException(`Message with ID ${dto.messageId} not found`);
    }
    if (message.role !== 'assistant' || ['pending', 'generating'].includes(normalizeGenerationStatus(message.status))) {
      throw new BadRequestException('Only completed assistant answers can be reported');
    }

    const created = await this.prisma.answerReport.create({
      data: {
        messageId: dto.messageId,
        userId: actor.id,
        reason: dto.reason,
        feedback: dto.feedback || null,
      },
    });

    return new AnswerReportEntity({
      id: created.id,
      userId: created.userId,
      messageId: created.messageId,
      reason: created.reason,
      feedback: created.feedback,
      conversationId: message.conversation.id,
      schoolId: message.conversation.space.schoolId,
      createdAt: created.createdAt,
      updatedAt: created.updatedAt,
    });
  }

  /**
   * Lists answer reports for admins (#125):
   * - Platform admins see reports across all schools (optionally filtered by `schoolId`).
   * - School admins see only reports belonging to their assigned school(s).
   */
  async findReports(
    actor: AuthenticatedUser,
    query?: ListReportsQueryDto,
  ): Promise<PaginatedAnswerReportsEntity> {
    const page = Math.max(1, query?.page ?? 1);
    const limit = Math.min(100, Math.max(1, query?.limit ?? 10));
    const skip = (page - 1) * limit;

    const scope = schoolsWithPermission(actor, 'metrics:view');
    if (scope !== 'all') {
      if (scope.length === 0 || (query?.schoolId && !scope.includes(query.schoolId))) {
        return new PaginatedAnswerReportsEntity({ data: [], total: 0, page, limit, totalPages: 1 });
      }
    }

    const schoolFilter: Prisma.SpaceWhereInput | undefined =
      scope === 'all'
        ? query?.schoolId
          ? { schoolId: query.schoolId }
          : undefined
        : { schoolId: query?.schoolId ? query.schoolId : { in: scope } };

    const where: Prisma.AnswerReportWhereInput = {
      ...(query?.reason ? { reason: query.reason } : {}),
      message: {
        deletedAt: null,
        conversation: {
          deletedAt: null,
          ...(schoolFilter ? { space: schoolFilter } : {}),
        },
      },
    };

    const [total, reports] = await Promise.all([
      this.prisma.answerReport.count({ where }),
      this.prisma.answerReport.findMany({
        where,
        include: {
          user: { select: { id: true, fullName: true, email: true } },
          message: {
            select: {
              content: true,
              conversation: { select: { id: true, title: true, space: { select: { schoolId: true } } } },
            },
          },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip,
        take: limit,
      }),
    ]);

    return new PaginatedAnswerReportsEntity({
      data: reports.map(
        (r) =>
          new AnswerReportEntity({
            id: r.id,
            messageId: r.messageId,
            userId: r.userId,
            reason: r.reason,
            feedback: r.feedback,
            reporter: new MonitoredUserEntity(r.user),
            conversationId: r.message.conversation.id,
            conversationTitle: r.message.conversation.title,
            schoolId: r.message.conversation.space.schoolId,
            messageContent: r.message.content,
            createdAt: r.createdAt,
            updatedAt: r.updatedAt,
          }),
      ),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit) || 1,
    });
  }
}
