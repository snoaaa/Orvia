import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiOperation, ApiParam, ApiProduces, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { CurrentUser, RequirePermission } from '../../auth/decorators/auth.decorators.js';
import type { AuthenticatedUser } from '../../auth/types/authenticated-user.js';
import {
  CreateConversationDto,
  AskQuestionDto,
  ListConversationsQueryDto,
  ListMonitoredConversationsQueryDto,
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
  MessageEntity,
  MessageGenerationStatusEntity,
  MonitoredConversationDetailEntity,
  PaginatedAnswerReportsEntity,
  PaginatedConversationsEntity,
  PaginatedMonitoredConversationsEntity,
  PaginatedSavedAnswersEntity,
  SavedAnswerEntity,
  ShareAnswerResultEntity,
  SharedAnswerViewEntity,
} from '../entities/index.js';
import { ChatRateLimitGuard, CountsAsQuestion } from '../guards/chat-rate-limit.guard.js';
import { ConversationMonitoringService, MONITORING_PERMISSION } from '../services/conversation-monitoring.service.js';
import { ConversationsService, type IdempotencyOutcome } from '../services/conversations.service.js';
import { pipeAnswerStream } from '../utils/answer-stream.util.js';

@ApiTags('Conversations')
@ApiBearerAuth('bearer-jwt')
@ApiResponse({ status: 401, description: 'Missing, invalid or expired token' })
@ApiResponse({ status: 403, description: 'Missing permission or suspended account' })
@ApiResponse({ status: 429, description: 'Too many requests in a minute; the `Retry-After` header gives the seconds to wait' })
@UseGuards(ChatRateLimitGuard)
@Controller('conversations')
export class ConversationsController {
  constructor(
    private readonly conversationsService: ConversationsService,
    private readonly monitoringService: ConversationMonitoringService,
  ) {}

  @Get()
  @RequirePermission('conversations:read')
  @ApiOperation({
    summary: 'List your conversations, newest first and paginated (#123)',
    description:
      'Returns only conversations owned by the authenticated user (even for admins; monitoring uses dedicated routes). ' +
      'Ordered newest first (updatedAt DESC, createdAt DESC, id DESC). Supports optional spaceId and title search (q).',
  })
  @ApiQuery({ name: 'page', required: false, description: 'Page number (minimum 1)' })
  @ApiQuery({ name: 'limit', required: false, description: 'Items per page (1-100)' })
  @ApiQuery({ name: 'spaceId', required: false, description: 'Filter by space UUID' })
  @ApiQuery({ name: 'q', required: false, description: 'Search in conversation title' })
  @ApiResponse({ status: 200, description: 'Paginated list of user conversations', type: PaginatedConversationsEntity })
  @ApiResponse({ status: 400, description: 'Invalid query parameters' })
  async getConversations(
    @Query() query: ListConversationsQueryDto,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<PaginatedConversationsEntity> {
    return this.conversationsService.findAll(actor, query);
  }

  @Post()
  @RequirePermission('conversations:create')
  @ApiOperation({
    summary: 'Start a new conversation thread (#121)',
    description:
      'Persists a conversation owned by the authenticated user for a space visible to them. ' +
      'The userId in the body must be the caller. Visibility follows the space list rules: document managers ' +
      'see every space of their school; a student or staff member sees a space only when it holds at least ' +
      'one available document published to them.',
  })
  @ApiResponse({ status: 201, description: 'Conversation created and persisted', type: ConversationEntity })
  @ApiResponse({
    status: 200,
    description: 'The same `clientRequestId` was already used: the conversation created the first time (#289)',
    type: ConversationEntity,
  })
  @ApiResponse({ status: 400, description: 'Validation failed (title trimmed, 1-191 characters)' })
  @ApiResponse({ status: 403, description: 'Caller cannot create a conversation for another user' })
  @ApiResponse({ status: 404, description: 'Space not found or not visible to the caller' })
  async createConversation(
    @Body() dto: CreateConversationDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Res({ passthrough: true }) res?: Response,
  ): Promise<ConversationEntity> {
    const outcome: IdempotencyOutcome = { replayed: false };
    const conversation = await this.conversationsService.create(dto, actor, outcome);
    // #289: a repeated clientRequestId answers 200 with the conversation it already created.
    if (outcome.replayed) res?.status(HttpStatus.OK);
    return conversation;
  }

  // Static prefix routes must precede `@Get(':id')` so NestJS doesn't route them into `ParseUUIDPipe`.

  @Get('saved-answers')
  @RequirePermission('conversations:read')
  @ApiOperation({
    summary: 'List your saved (bookmarked) answers (#125)',
    description: 'Returns paginated bookmarked assistant answers owned by the caller, newest first.',
  })
  @ApiQuery({ name: 'page', required: false, description: 'Page number (minimum 1)' })
  @ApiQuery({ name: 'limit', required: false, description: 'Items per page (1-100)' })
  @ApiResponse({ status: 200, description: 'Paginated saved answers', type: PaginatedSavedAnswersEntity })
  async getSavedAnswers(
    @Query() query: ListSavedAnswersQueryDto,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<PaginatedSavedAnswersEntity> {
    return this.conversationsService.findSavedAnswers(actor, query);
  }

  @Post('saved-answers')
  @RequirePermission('answers:save')
  @ApiOperation({ summary: 'Bookmark or save an assistant answer (#125)' })
  @ApiResponse({ status: 201, description: 'Answer saved', type: SavedAnswerEntity })
  @ApiResponse({ status: 400, description: 'Invalid UUID or message is not a completed assistant answer' })
  @ApiResponse({ status: 404, description: 'Message not found' })
  async saveAnswer(
    @Body() dto: SaveAnswerDto,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<SavedAnswerEntity> {
    return this.conversationsService.saveAnswer(dto, actor);
  }

  @Delete('saved-answers/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('answers:save')
  @ApiOperation({ summary: 'Remove a saved answer bookmark (#125)' })
  @ApiParam({ name: 'id', description: 'Saved answer UUID' })
  @ApiResponse({ status: 204, description: 'Saved answer removed' })
  @ApiResponse({ status: 400, description: 'Invalid UUID' })
  @ApiResponse({ status: 404, description: 'Saved answer not found' })
  async removeSavedAnswer(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<void> {
    return this.conversationsService.removeSavedAnswer(id, actor);
  }

  @Get('shared/:token')
  @RequirePermission('conversations:read')
  @ApiOperation({
    summary: 'View a shared answer with receiver-scoped citations (#125)',
    description:
      'Resolves a signed share link. Any citation whose source document the signed-in receiver cannot access ' +
      'is stripped and counted in redactedCitationsCount.',
  })
  @ApiParam({ name: 'token', description: 'Signed share token' })
  @ApiResponse({ status: 200, description: 'Shared answer view', type: SharedAnswerViewEntity })
  @ApiResponse({ status: 404, description: 'Shared answer not found or expired' })
  async getSharedAnswer(
    @Param('token') token: string,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<SharedAnswerViewEntity> {
    return this.conversationsService.getSharedAnswer(token, actor);
  }

  @Get('reports')
  @RequirePermission('metrics:view')
  @ApiOperation({
    summary: 'List reported answers for admin monitoring (#125)',
    description:
      'Platform admins see reports from all schools; school admins see only reports from their assigned school(s).',
  })
  @ApiQuery({ name: 'page', required: false, description: 'Page number (minimum 1)' })
  @ApiQuery({ name: 'limit', required: false, description: 'Items per page (1-100)' })
  @ApiQuery({ name: 'schoolId', required: false, description: 'Filter by school UUID' })
  @ApiQuery({ name: 'reason', required: false, description: 'Filter by report reason' })
  @ApiResponse({ status: 200, description: 'Paginated answer reports', type: PaginatedAnswerReportsEntity })
  async getReports(
    @Query() query: ListReportsQueryDto,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<PaginatedAnswerReportsEntity> {
    return this.conversationsService.findReports(actor, query);
  }

  @Post('reports')
  @RequirePermission('answers:report')
  @ApiOperation({ summary: 'Report a hallucinated or incorrect answer (#125)' })
  @ApiResponse({ status: 201, description: 'Report logged', type: AnswerReportEntity })
  @ApiResponse({ status: 400, description: 'Invalid reason or non-assistant message' })
  @ApiResponse({ status: 404, description: 'Message not found' })
  async reportAnswer(
    @Body() dto: ReportAnswerDto,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<AnswerReportEntity> {
    return this.conversationsService.reportAnswer(dto, actor);
  }

  @Get('monitoring')
  @RequirePermission(MONITORING_PERMISSION)
  @ApiOperation({
    summary: 'Monitor the conversations of your scope (#129)',
    description:
      'Admin monitoring: platform admins see every school, school admins only their own (`metrics:view`). ' +
      'Metadata only (user, school, space, counts, dates), never the messages. Newest activity first. ' +
      'Filters: schoolId, user (name or email), from/to (activity dates), reported.',
  })
  @ApiResponse({ status: 200, description: 'Paginated conversations', type: PaginatedMonitoredConversationsEntity })
  @ApiResponse({ status: 400, description: 'Invalid filter value' })
  @ApiResponse({ status: 403, description: 'Missing metrics:view' })
  async getMonitoredConversations(
    @Query() query: ListMonitoredConversationsQueryDto,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<PaginatedMonitoredConversationsEntity> {
    return this.monitoringService.list(actor, query);
  }

  @Get('monitoring/:id')
  @RequirePermission(MONITORING_PERMISSION)
  @ApiOperation({
    summary: 'Reported answers of a monitored conversation (#129)',
    description:
      'The conversation metadata and only its reported answers, each with the question before it, its ' +
      'citations and its reports (reason, comment, reporter). Other messages are never returned. A conversation ' +
      "outside the admin's schools answers 404.",
  })
  @ApiParam({ name: 'id', description: 'Conversation UUID' })
  @ApiResponse({ status: 200, description: 'Monitored conversation', type: MonitoredConversationDetailEntity })
  @ApiResponse({ status: 400, description: 'Invalid conversation id' })
  @ApiResponse({ status: 404, description: "Unknown or deleted conversation, or another school's" })
  async getMonitoredConversation(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<MonitoredConversationDetailEntity> {
    return this.monitoringService.findOne(id, actor);
  }

  @Get(':id')
  @RequirePermission('conversations:read')
  @ApiOperation({
    summary: 'Get conversation details with chronological messages and citations (#123)',
    description:
      'Returns the conversation only if owned by the authenticated user. Returns 404 for unknown, deleted, or another user’s conversation.',
  })
  @ApiParam({ name: 'id', description: 'Conversation UUID' })
  @ApiResponse({ status: 200, description: 'Conversation details with messages and citations', type: ConversationDetailEntity })
  @ApiResponse({ status: 400, description: 'Invalid conversation UUID' })
  @ApiResponse({ status: 404, description: 'Conversation not found' })
  async getConversationById(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<ConversationDetailEntity> {
    return this.conversationsService.findById(id, actor);
  }

  @Get(':id/messages')
  @RequirePermission('conversations:read')
  @ApiOperation({
    summary: 'Get messages and citations for a conversation (#123)',
    description:
      'Returns the chronological messages and citations only if the conversation is owned by the authenticated user.',
  })
  @ApiParam({ name: 'id', description: 'Conversation UUID' })
  @ApiResponse({ status: 200, description: 'Messages list', type: [MessageEntity] })
  @ApiResponse({ status: 400, description: 'Invalid conversation UUID' })
  @ApiResponse({ status: 404, description: 'Conversation not found' })
  async getMessages(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<MessageEntity[]> {
    return this.conversationsService.findMessages(id, actor);
  }

  @Get(':id/messages/:messageId/status')
  @RequirePermission('conversations:read')
  @ApiOperation({
    summary: 'Poll the generation status of a message (#122)',
    description:
      'Returns pending, generating, done, or failed for a message in a conversation owned by the caller. ' +
      'Includes the full answer and citations once status is done.',
  })
  @ApiParam({ name: 'id', description: 'Conversation UUID' })
  @ApiParam({ name: 'messageId', description: 'Message UUID' })
  @ApiResponse({ status: 200, description: 'Generation status', type: MessageGenerationStatusEntity })
  @ApiResponse({ status: 400, description: 'Invalid conversation or message UUID' })
  @ApiResponse({ status: 404, description: 'Conversation or message not found' })
  async getMessageStatus(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('messageId', new ParseUUIDPipe()) messageId: string,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<MessageGenerationStatusEntity> {
    return this.conversationsService.getMessageStatus(id, messageId, actor);
  }

  @Post(':id/messages/:messageId/share')
  @RequirePermission('conversations:read')
  @ApiOperation({
    summary: 'Create a shareable link and text for an assistant answer (#125)',
    description:
      'Generates a signed share token for a completed assistant answer owned by the caller. ' +
      'When opened by a receiver via GET /conversations/shared/:token, citations are filtered to documents the receiver may see.',
  })
  @ApiParam({ name: 'id', description: 'Conversation UUID' })
  @ApiParam({ name: 'messageId', description: 'Message UUID' })
  @ApiResponse({ status: 201, description: 'Share link generated', type: ShareAnswerResultEntity })
  @ApiResponse({ status: 400, description: 'Invalid UUID or message is not a completed assistant answer' })
  @ApiResponse({ status: 404, description: 'Message not found' })
  async shareAnswer(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('messageId', new ParseUUIDPipe()) messageId: string,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<ShareAnswerResultEntity> {
    return this.conversationsService.createShareLink(id, messageId, actor);
  }

  @Post(':id/messages')
  @RequirePermission('messages:send')
  @CountsAsQuestion()
  @ApiOperation({
    summary: 'Ask a question in a conversation (#119, #121)',
    description:
      'Body: the `question` and, optionally, `spaceIds` to search only some spaces. Answers 201 with the **pending ' +
      'answer**: poll `GET /conversations/{id}/messages/{messageId}/status` with its `id` until `status` is ' +
      '`done` (or `failed`); the final answer has its text with citation markers `[n]`, its `citations` and ' +
      '`notEnoughEvidence`. The question and the pending assistant message are stored immediately and the answer, ' +
      'citations and retrieved passages are stored when it completes (#121). See "Chat contract (#119)" in the API README.',
  })
  @ApiParam({ name: 'id', description: 'Conversation UUID' })
  @ApiBody({
    type: AskQuestionDto,
    examples: {
      question: { summary: 'A question', value: { question: 'How does backpropagation use the chain rule?' } },
      inSomeSpaces: {
        summary: 'A question searched in some spaces only',
        value: {
          question: 'What is on the exam?',
          spaceIds: ['123e4567-e89b-12d3-a456-426614174011', '123e4567-e89b-12d3-a456-426614174012'],
        },
      },
    },
  })
  @ApiResponse({ status: 201, description: 'Question accepted; the answer is pending', type: MessageEntity })
  @ApiResponse({
    status: 200,
    description:
      'The same `clientRequestId` was already used in this conversation: the answer created the first time is ' +
      'returned and no second question is stored (#289)',
    type: MessageEntity,
  })
  @ApiResponse({ status: 400, description: 'Invalid conversation id, empty, too long or binary question, invalid spaceIds, or any other field' })
  @ApiResponse({ status: 404, description: "Unknown or deleted conversation, or another user's" })
  async askQuestion(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: AskQuestionDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Res({ passthrough: true }) res?: Response,
  ): Promise<MessageEntity> {
    const outcome: IdempotencyOutcome = { replayed: false };
    const message = await this.conversationsService.askQuestion(id, dto, actor, outcome);
    // #289: a repeated clientRequestId answers 200 with the answer already created, no second question.
    if (outcome.replayed) res?.status(HttpStatus.OK);
    return message;
  }

  @Post(':id/messages/stream')
  @RequirePermission('messages:send')
  @CountsAsQuestion()
  @ApiProduces('text/event-stream')
  @ApiOperation({
    summary: 'Ask a question and receive the answer as it is generated (#258)',
    description:
      'Same body, permission, rate limit (one question per call) and validation as `POST /conversations/{id}/messages`, ' +
      'but the answer is streamed as Server-Sent Events on this same response (`Content-Type: text/event-stream`). ' +
      'Send the Bearer token in the header: `fetch` streaming works in the apps, `EventSource` cannot send it. ' +
      'Events, each `event: <name>` then one line `data: <json>`: **start** `{conversationId, messageId, userMessageId}`; ' +
      '**delta** `{index, text}` (the text so far is the concatenation, it may still contain citation markers); ' +
      '**final** `{message, replacedText}`: `message` is exactly what `GET /conversations/{id}/messages/{messageId}/status` ' +
      'returns as `answer` (verified citations included) and is the text to keep, `replacedText` is true when it differs ' +
      'from the deltas shown so far; **error** `{code, message, retryable}` (the message is then stored as failed, like ' +
      'polling reports it). A `: keep-alive` comment line is sent every 15 seconds. The stream ends after `final` or ' +
      '`error`. The question and the answer are stored whatever the client does: if the connection drops, the generation ' +
      'continues and the answer is available with `GET .../status` or `GET /conversations/{id}`. Errors before the stream ' +
      'starts (400, 403, 404, 429) are the usual JSON. See "Chat contract (#119)" in the API README.',
  })
  @ApiParam({ name: 'id', description: 'Conversation UUID' })
  @ApiBody({
    type: AskQuestionDto,
    examples: { question: { summary: 'A question', value: { question: 'How does backpropagation use the chain rule?' } } },
  })
  @ApiResponse({
    status: 200,
    description: 'An event stream: start, delta (0..n), then final or error',
    content: { 'text/event-stream': { schema: { type: 'string' } } },
  })
  @ApiResponse({ status: 400, description: 'Invalid conversation id, empty, too long or binary question, invalid spaceIds, or any other field' })
  @ApiResponse({ status: 404, description: "Unknown or deleted conversation, or another user's" })
  async streamAnswer(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: AskQuestionDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    // Anything that can fail with a normal HTTP error (404 here, 400/403/429 in the pipes and guards) happens
    // before the first byte is written, so those answers stay plain JSON.
    const session = await this.conversationsService.askQuestionStream(id, dto, actor);
    await pipeAnswerStream(req, res, session);
  }

  @Patch(':id')
  @RequirePermission('conversations:update')
  @ApiOperation({
    summary: 'Rename a conversation (#124)',
    description:
      'Updates the title of a conversation owned by the authenticated user. Returns 404 for unknown, deleted, or another user’s conversation.',
  })
  @ApiParam({ name: 'id', description: 'Conversation UUID' })
  @ApiResponse({ status: 200, description: 'Conversation renamed', type: ConversationEntity })
  @ApiResponse({ status: 400, description: 'Invalid UUID or title' })
  @ApiResponse({ status: 404, description: 'Conversation not found' })
  async renameConversation(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateConversationDto,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<ConversationEntity> {
    return this.conversationsService.rename(id, dto, actor);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('conversations:delete')
  @ApiOperation({
    summary: 'Soft-delete a conversation (#124)',
    description:
      'Soft-deletes a conversation owned by the authenticated user so it disappears from their history. Returns 404 for unknown, already-deleted, or another user’s conversation.',
  })
  @ApiParam({ name: 'id', description: 'Conversation UUID' })
  @ApiResponse({ status: 204, description: 'Conversation soft-deleted' })
  @ApiResponse({ status: 400, description: 'Invalid conversation UUID' })
  @ApiResponse({ status: 404, description: 'Conversation not found' })
  async deleteConversation(
    @Param('id', new ParseUUIDPipe()) id: string,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<void> {
    return this.conversationsService.remove(id, actor);
  }
}
