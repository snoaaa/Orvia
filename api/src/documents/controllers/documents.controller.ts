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
  Put,
  Query,
  Req,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiOperation, ApiParam, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { CurrentUser, RequirePermission, RequireRole } from '../../auth/decorators/auth.decorators.js';
import type { AuthenticatedUser } from '../../auth/types/authenticated-user.js';
import {
  AddDocumentAccessDto,
  CreateDocumentDto,
  CreateSpaceDto,
  ListDocumentsQueryDto,
  ListSpacesQueryDto,
  OfflineEstimateQueryDto,
  ReplaceDocumentAccessDto,
  TriggerCollectionReindexDto,
  TriggerSpaceIndexingDto,
  UpdateDocumentDto,
  UpdateSpaceDto,
  UploadDocumentDto,
} from '../dto/index.js';
import {
  DocumentAccessOptionsEntity,
  DocumentAccessRuleEntity,
  DocumentProcessingStatusEntity,
  DocumentEntity,
  DocumentVersionItemEntity,
  OfflineEstimateEntity,
  PaginatedDocumentsEntity,
  PaginatedSpacesEntity,
  RetryVersionResultEntity,
  SpaceEntity,
  SpaceIndexingTriggerResultEntity,
  ValidatedFileEntity,
} from '../entities/index.js';
import type { UploadedFile as IUploadedFile } from '../interfaces/index.js';
import { SpaceIndexingTriggerService } from '../outbox/index.js';
import { DocumentAccessService } from '../services/document-access.service.js';
import { DocumentsService } from '../services/documents.service.js';
import { RangeNotSatisfiableException } from '../utils/http-range.util.js';
import { auditContextFromRequest } from '../../audit/utils/audit-request-context.util.js';

@ApiTags('Documents')
@ApiBearerAuth('bearer-jwt')
@ApiResponse({ status: 401, description: 'Missing, invalid or expired token' })
@ApiResponse({ status: 403, description: 'Missing permission, suspended account, or another school' })
@Controller('documents')
export class DocumentsController {
  constructor(
    private readonly documentsService: DocumentsService,
    private readonly documentAccessService: DocumentAccessService,
    private readonly spaceIndexingTriggerService: SpaceIndexingTriggerService,
  ) {}

  @Get()
  @RequirePermission('documents:read')
  @ApiOperation({
    summary: 'List the documents you may see, with filters (#111)',
    description:
      'Platform admins get every document; document managers every document of their schools, any status; ' +
      'other readers (staff, students, parents) only documents published to them that have an available version, ' +
      'so they never see a document still in processing. Deleted documents are never listed. ' +
      'Filters combine with AND: spaceId, q (title), tags (whole tags, all required), status and type of the ' +
      'current version. Same page/limit contract as the other lists: page defaults to 1, limit to 10 and is ' +
      'capped at 100, newest first. Returns { data, total, page, limit, totalPages }; each item has its currentVersion.',
  })
  @ApiResponse({ status: 400, description: 'Invalid filter value' })
  @ApiQuery({ name: 'page', required: false, description: 'Page number (minimum 1)' })
  @ApiQuery({ name: 'limit', required: false, description: 'Items per page (1-100)' })
  @ApiResponse({ status: 200, description: 'Paginated list of documents', type: PaginatedDocumentsEntity })
  async getDocuments(
    @Query() query: ListDocumentsQueryDto,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<PaginatedDocumentsEntity> {
    return this.documentsService.findAllDocuments(actor, query);
  }

  @Get('offline-estimate')
  @RequirePermission('offline:select', 'documents:read')
  @ApiOperation({
    summary: 'Size of the documents you could keep offline, per space (#287)',
    description:
      'For the documents you may read (same visibility as GET /documents) that have an available version, measures ' +
      'the real file size in storage and returns the totals per space. With spaceId it also returns the documents of ' +
      'that space (latest available version, size, MIME type): what the mobile app downloads. A file that cannot be ' +
      'measured has sizeBytes null and counts in unknownSizeCount. At most 1000 documents are measured; truncated ' +
      'says when there are more.',
  })
  @ApiQuery({ name: 'spaceId', required: false, description: 'Also return the documents of this space' })
  @ApiResponse({ status: 200, description: 'Totals per space and, with spaceId, its documents', type: OfflineEstimateEntity })
  @ApiResponse({ status: 400, description: 'Invalid spaceId' })
  @ApiResponse({ status: 403, description: 'Missing permission offline:select or documents:read' })
  async getOfflineEstimate(
    @Query() query: OfflineEstimateQueryDto,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<OfflineEstimateEntity> {
    return this.documentsService.getOfflineEstimate(actor, query);
  }

  @Get('spaces')
  @RequirePermission('spaces:read')
  @ApiOperation({
    summary: 'List the document spaces you may see, paginated and alphabetical (§4.7, #99)',
    description:
      'Platform admins see every space; roles with documents:manage see every space of their school(s); staff, ' +
      'students and guests only the spaces holding at least one available document published to them ' +
      '(guests: explicitly shared with their role, class, group, or account). ' +
      'Same page/limit contract as the other lists: page defaults to 1, limit to 10 and is capped at 100. ' +
      'Returns { data, total, page, limit, totalPages }.',
  })
  @ApiQuery({ name: 'page', required: false, description: 'Page number (minimum 1)' })
  @ApiQuery({ name: 'limit', required: false, description: 'Items per page (1-100)' })
  @ApiQuery({ name: 'search', required: false, description: 'Name contains (case-insensitive)' })
  @ApiQuery({ name: 'schoolId', required: false, description: 'Only the spaces of this school (UUID)' })
  @ApiResponse({ status: 200, description: 'Paginated list of spaces', type: PaginatedSpacesEntity })
  async getSpaces(
    @Query() query: ListSpacesQueryDto,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<PaginatedSpacesEntity> {
    return this.documentsService.findAllSpaces(actor, query);
  }

  @Post('spaces')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermission('spaces:create')
  @ApiOperation({
    summary: 'Create a document space in one of your schools (§4.1, #97)',
    description:
      'Requires spaces:create (also covered by documents:manage) in the school given by schoolId, which is ' +
      'mandatory for everyone, platform admins included. The name is unique within the school. ' +
      'language defaults to en, privacy to public.',
  })
  @ApiResponse({ status: 201, description: 'Space created', type: SpaceEntity })
  @ApiResponse({ status: 400, description: 'Invalid payload: missing or malformed schoolId, empty or too long name, unknown language or privacy, unknown field' })
  @ApiResponse({ status: 403, description: 'Missing spaces:create, or the school is outside your scope' })
  @ApiResponse({ status: 404, description: 'School not found' })
  @ApiResponse({ status: 409, description: 'The school already has a space with this name' })
  async createSpace(
    @Body() dto: CreateSpaceDto,
    @Req() req: Request,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<SpaceEntity> {
    return this.documentsService.createSpace(dto, actor, auditContextFromRequest(req));
  }

  @Get('spaces/:id')
  @RequirePermission('spaces:read')
  @ApiOperation({
    summary: 'Get a document space by ID (§4.5, §4.7, #89, #99)',
    description:
      'Same visibility rule as GET /documents/spaces: a space the caller may not see is answered 404, like an ' +
      'unknown or deleted space.',
  })
  @ApiParam({ name: 'id', description: 'Space UUID' })
  @ApiResponse({ status: 200, description: 'Space retrieved successfully', type: SpaceEntity })
  @ApiResponse({ status: 400, description: 'Invalid UUID' })
  @ApiResponse({ status: 404, description: 'Space not found, deleted, or outside what the caller may see' })
  async getSpaceById(@Param('id', new ParseUUIDPipe()) id: string, @CurrentUser() actor: AuthenticatedUser): Promise<SpaceEntity> {
    return this.documentsService.findSpaceById(id, actor);
  }

  @Patch('spaces/:id')
  @RequirePermission('spaces:update')
  @ApiOperation({
    summary: 'Edit a document space (§4.1, #97)',
    description:
      'Updates the name, description, main language and/or privacy; fields left out are unchanged and at least ' +
      'one is required. The school of a space cannot be changed. Requires spaces:update (also covered by ' +
      'documents:manage) in the school of the space. Writes a space_updated audit event listing the changed fields.',
  })
  @ApiParam({ name: 'id', description: 'Space UUID' })
  @ApiResponse({ status: 200, description: 'Space updated (or already up to date)', type: SpaceEntity })
  @ApiResponse({ status: 400, description: 'Invalid UUID, empty body, empty or too long name, unknown language or privacy, unknown field (including schoolId)' })
  @ApiResponse({ status: 403, description: 'Missing spaces:update, or the space belongs to a school outside your scope' })
  @ApiResponse({ status: 404, description: 'Space not found' })
  @ApiResponse({ status: 409, description: 'The school already has a space with this name' })
  async updateSpace(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateSpaceDto,
    @Req() req: Request,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<SpaceEntity> {
    return this.documentsService.updateSpace(id, dto, actor, auditContextFromRequest(req));
  }

  @Delete('spaces/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('spaces:delete')
  @ApiOperation({
    summary: 'Delete a document space (soft delete) (§4.1, #98)',
    description:
      'The space disappears from every list, search and retrieval, and so do its documents; the row stays in the ' +
      'database and its name can be reused in the school. Requires spaces:delete (also covered by ' +
      'documents:manage) in the school of the space. Writes a space_deleted audit event.',
  })
  @ApiParam({ name: 'id', description: 'Space UUID' })
  @ApiResponse({ status: 204, description: 'Space deleted' })
  @ApiResponse({ status: 400, description: 'Invalid UUID' })
  @ApiResponse({ status: 403, description: 'Missing spaces:delete, or the space belongs to a school outside your scope' })
  @ApiResponse({ status: 404, description: 'Space not found or already deleted' })
  async deleteSpace(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<void> {
    await this.documentsService.deleteSpace(id, actor, auditContextFromRequest(req));
  }

  @Post('spaces/:id/reindex')
  @HttpCode(HttpStatus.ACCEPTED)
  @RequirePermission('documents:manage')
  @ApiOperation({
    summary: 'Trigger RAG indexing for a whole document space (§5.2, #224)',
    description:
      'Queues indexing/reindexing requests via the transactional outbox for eligible active documents in the space. ' +
      'Resets triggered versions to status `pending`, forwards storage keys, checksums, space language hint, and access ' +
      'snapshots without transmitting file contents. When RAG is down, outbox retry retains pending events without losing them.',
  })
  @ApiParam({ name: 'id', description: 'Space UUID' })
  @ApiBody({ type: TriggerSpaceIndexingDto, required: false })
  @ApiResponse({ status: 202, description: 'Space indexing request queued', type: SpaceIndexingTriggerResultEntity })
  @ApiResponse({ status: 400, description: 'Invalid UUID, invalid trigger body, or deactivated school' })
  @ApiResponse({ status: 403, description: 'Missing documents:manage, or space belongs to another school' })
  @ApiResponse({ status: 404, description: 'Space not found or deleted' })
  async triggerSpaceIndexing(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: TriggerSpaceIndexingDto,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<SpaceIndexingTriggerResultEntity> {
    return this.spaceIndexingTriggerService.triggerSpace(id, actor, dto);
  }

  @Post('collection/reindex')
  @HttpCode(HttpStatus.ACCEPTED)
  @RequireRole('PLATFORM_ADMIN', 'SCHOOL_ADMIN')
  @ApiOperation({
    summary: 'Trigger background collection or school-wide RAG reindexing (#238)',
    description:
      'Starts a non-interrupting reindex job: PLATFORM_ADMIN may trigger a full platform blue/green collection rebuild; ' +
      'SCHOOL_ADMIN may reindex only their own school. Staff and students are forbidden.',
  })
  @ApiBody({ type: TriggerCollectionReindexDto, required: false })
  @ApiResponse({ status: 202, description: 'Collection reindex queued' })
  @ApiResponse({ status: 403, description: 'Only PLATFORM_ADMIN or SCHOOL_ADMIN in scope may trigger reindexing' })
  async triggerCollectionReindex(
    @Body() dto: TriggerCollectionReindexDto,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    return this.spaceIndexingTriggerService.triggerCollectionReindex(actor, dto);
  }

  @Get('collection/reindex/:reindexId')
  @RequireRole('PLATFORM_ADMIN', 'SCHOOL_ADMIN')
  @ApiOperation({
    summary: 'Inspect progress and cutover state of a collection reindex run (#238)',
  })
  @ApiParam({ name: 'reindexId', description: 'Reindex run UUID' })
  @ApiResponse({ status: 200, description: 'Live reindex status and progress counts' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  async getCollectionReindexStatus(
    @Param('reindexId', new ParseUUIDPipe()) reindexId: string,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    return this.spaceIndexingTriggerService.getCollectionReindexStatus(reindexId, actor);
  }

  @Post('collection/reindex/:reindexId/cutover')
  @HttpCode(HttpStatus.OK)
  @RequireRole('PLATFORM_ADMIN')
  @ApiOperation({
    summary: 'Switch live RAG collection alias to a completed shadow build (#238)',
  })
  async cutoverCollectionReindex(
    @Param('reindexId', new ParseUUIDPipe()) reindexId: string,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    return this.spaceIndexingTriggerService.cutoverCollectionReindex(reindexId, actor);
  }

  @Post('collection/reindex/:reindexId/cancel')
  @HttpCode(HttpStatus.OK)
  @RequireRole('PLATFORM_ADMIN', 'SCHOOL_ADMIN')
  @ApiOperation({
    summary: 'Cancel an active reindex run and drop any inactive shadow collection (#238)',
  })
  async cancelCollectionReindex(
    @Param('reindexId', new ParseUUIDPipe()) reindexId: string,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    return this.spaceIndexingTriggerService.cancelCollectionReindex(reindexId, actor);
  }

  @Post('versions/:versionId/reindex')
  @HttpCode(HttpStatus.ACCEPTED)
  @RequireRole('PLATFORM_ADMIN', 'SCHOOL_ADMIN')
  @ApiOperation({
    summary: 'Reindex any active document version on demand (admin only, #238)',
  })
  @ApiParam({ name: 'versionId', description: 'Document version UUID' })
  @ApiResponse({ status: 202, description: 'Version reindex queued', type: RetryVersionResultEntity })
  async reindexDocumentVersion(
    @Param('versionId', ParseUUIDPipe) versionId: string,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<RetryVersionResultEntity> {
    return this.documentsService.reindexDocumentVersion(versionId, actor);
  }

  @Post('versions/:versionId/retry')
  @HttpCode(HttpStatus.ACCEPTED)
  @RequirePermission('documents:manage')
  @ApiOperation({
    summary: 'Retry processing a failed document version (#235)',
    description:
      'Resets a document version in `error` status back to `pending`, creates a fresh processing job, and enqueues ' +
      'a transactional outbox event so the RAG worker re-indexes it. Returns 409 if the version is not in `error`.',
  })
  @ApiParam({ name: 'versionId', description: 'Document version UUID' })
  @ApiResponse({ status: 202, description: 'Retry queued', type: RetryVersionResultEntity })
  @ApiResponse({ status: 400, description: 'Invalid UUID or deactivated school' })
  @ApiResponse({ status: 403, description: 'Missing documents:manage, or version belongs to another school' })
  @ApiResponse({ status: 404, description: 'Document version not found or deleted' })
  @ApiResponse({ status: 409, description: 'Version is not in error status' })
  async retryDocumentVersion(
    @Param('versionId', ParseUUIDPipe) versionId: string,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<RetryVersionResultEntity> {
    return this.documentsService.retryDocumentVersion(versionId, actor);
  }

  @Get(':id')
  @RequirePermission('documents:read')
  @ApiOperation({
    summary: 'Get document details by ID',
    description:
      'Document managers of the school see any document. Other readers only see a document published to them ' +
      '(#109, see POST /documents/{id}/access); a document without publication rules is a draft.',
  })
  @ApiParam({ name: 'id', description: 'Document UUID' })
  @ApiResponse({ status: 200, description: 'Document retrieved', type: DocumentEntity })
  @ApiResponse({ status: 403, description: 'Another school, or the document is not published to you' })
  @ApiResponse({ status: 404, description: 'Document not found' })
  async getDocumentById(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() actor: AuthenticatedUser): Promise<DocumentEntity> {
    return this.documentsService.findDocumentById(id, actor);
  }

  @Get(':id/status')
  @RequirePermission('documents:manage')
  @ApiOperation({
    summary: 'Processing status of a document (#112)',
    description:
      "The current version's status (pending, ocr, segmentation, indexing, available, error), the failure reason " +
      'and when the status changed, plus the processing jobs of that version. Document managers only: readers never ' +
      'see processing states. Poll it to follow processing.',
  })
  @ApiParam({ name: 'id', description: 'Document UUID' })
  @ApiResponse({ status: 200, description: 'Processing status', type: DocumentProcessingStatusEntity })
  @ApiResponse({ status: 400, description: 'Invalid document id' })
  @ApiResponse({ status: 404, description: 'Document not found or deleted' })
  async getDocumentStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<DocumentProcessingStatusEntity> {
    return this.documentsService.getProcessingStatus(id, actor);
  }

  @Post(':id/retry')
  @HttpCode(HttpStatus.ACCEPTED)
  @RequirePermission('documents:manage')
  @ApiOperation({
    summary: "Retry processing of a document's current failed version (#235)",
    description:
      'Transitions the current failed (`error`) version back to `pending`, records a new processing job, and queues ' +
      're-indexing through the transactional outbox. Document managers only.',
  })
  @ApiParam({ name: 'id', description: 'Document UUID' })
  @ApiResponse({ status: 202, description: 'Retry queued', type: RetryVersionResultEntity })
  @ApiResponse({ status: 400, description: 'Invalid UUID or deactivated school' })
  @ApiResponse({ status: 403, description: 'Missing documents:manage, or document belongs to another school' })
  @ApiResponse({ status: 404, description: 'Document or version not found or deleted' })
  @ApiResponse({ status: 409, description: 'Current version is not in error status' })
  async retryDocument(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<RetryVersionResultEntity> {
    return this.documentsService.retryCurrentDocumentVersion(id, actor);
  }

  @Post(':id/reindex')
  @HttpCode(HttpStatus.ACCEPTED)
  @RequireRole('PLATFORM_ADMIN', 'SCHOOL_ADMIN')
  @ApiOperation({
    summary: "Reindex a document's current version on demand (admin only, #238)",
  })
  @ApiParam({ name: 'id', description: 'Document UUID' })
  @ApiResponse({ status: 202, description: 'Document reindex queued', type: RetryVersionResultEntity })
  async reindexDocument(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<RetryVersionResultEntity> {
    return this.documentsService.reindexCurrentDocumentVersion(id, actor);
  }

  @Get(':id/access')
  @RequirePermission('documents:manage')
  @ApiOperation({
    summary: 'List who a document is published to (#109)',
    description: 'The publication rules of the document, oldest first, with the name of each target.',
  })
  @ApiParam({ name: 'id', description: 'Document UUID' })
  @ApiResponse({ status: 200, description: 'Publication rules', type: [DocumentAccessRuleEntity] })
  @ApiResponse({ status: 400, description: 'Invalid document id' })
  @ApiResponse({ status: 404, description: 'Document not found or deleted' })
  async listDocumentAccess(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<DocumentAccessRuleEntity[]> {
    return this.documentAccessService.listRules(id, actor);
  }

  @Get(':id/access/options')
  @RequirePermission('documents:manage')
  @ApiOperation({
    summary: 'List the targets a document can be published to (#117)',
    description:
      "For the access editor: the document's school, the roles of a school (platform roles excluded), and the " +
      'non-deleted groups of the school, split into classes and other groups. Same scope as the other access routes.',
  })
  @ApiParam({ name: 'id', description: 'Document UUID' })
  @ApiResponse({ status: 200, description: 'Publication targets', type: DocumentAccessOptionsEntity })
  @ApiResponse({ status: 400, description: 'Invalid document id' })
  @ApiResponse({ status: 403, description: 'Missing permission, or a document of another school' })
  @ApiResponse({ status: 404, description: 'Document not found or deleted' })
  async listDocumentAccessOptions(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<DocumentAccessOptionsEntity> {
    return this.documentAccessService.listOptions(id, actor);
  }

  @Post(':id/access')
  @RequirePermission('documents:manage')
  @ApiOperation({
    summary: 'Publish a document to a school, role, class, group or user (#109)',
    description:
      "Adds publication rules. Every target must belong to the document's school: the school itself, a school role " +
      '(not a platform role), a class or group of the school, or a user with a role in the school (e.g. a parent or ' +
      'guest shared explicitly). Targets the document already has are skipped. A document without any rule is a ' +
      'draft that only document managers see. Platform admins can publish any document; others only documents of ' +
      'the schools where they hold documents:manage. Records a document_published audit event. ' +
      'Answers with all the rules of the document.',
  })
  @ApiParam({ name: 'id', description: 'Document UUID' })
  @ApiBody({ type: AddDocumentAccessDto })
  @ApiResponse({ status: 201, description: 'All the publication rules of the document', type: [DocumentAccessRuleEntity] })
  @ApiResponse({ status: 400, description: "Invalid body, or a target outside the document's school" })
  @ApiResponse({ status: 404, description: 'Document not found or deleted' })
  async addDocumentAccess(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AddDocumentAccessDto,
    @Req() req: Request,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<DocumentAccessRuleEntity[]> {
    return this.documentAccessService.addRules(id, dto, actor, auditContextFromRequest(req));
  }

  @Put(':id/access')
  @RequirePermission('documents:manage')
  @ApiOperation({
    summary: "Replace a document's access rules (#110)",
    description:
      'Sets the complete list of publication rules: targets not in the list are removed, new ones added, the others ' +
      'kept. An empty list turns the document back into a draft. Same target checks as POST. Applies at once: ' +
      'readers who lose the document get 403 on their next request, and the next mobile sync removes it from their ' +
      'offline data (a sync_changes row, and their offline selections of it are deleted). Records ' +
      'document_access_changed unless nothing changed. Answers with the new rules.',
  })
  @ApiParam({ name: 'id', description: 'Document UUID' })
  @ApiBody({ type: ReplaceDocumentAccessDto })
  @ApiResponse({ status: 200, description: 'The new publication rules', type: [DocumentAccessRuleEntity] })
  @ApiResponse({ status: 400, description: "Invalid body, or a target outside the document's school" })
  @ApiResponse({ status: 404, description: 'Document not found or deleted' })
  async replaceDocumentAccess(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReplaceDocumentAccessDto,
    @Req() req: Request,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<DocumentAccessRuleEntity[]> {
    return this.documentAccessService.replaceRules(id, dto, actor, auditContextFromRequest(req));
  }

  @Delete(':id/access/:ruleId')
  @RequirePermission('documents:manage')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Remove one access rule of a document (#110)',
    description:
      'Readers reached only through this rule lose the document at once, and the next mobile sync removes it from ' +
      'their offline data. Removing the last rule makes the document a draft. Records document_access_changed.',
  })
  @ApiParam({ name: 'id', description: 'Document UUID' })
  @ApiParam({ name: 'ruleId', description: 'Access rule UUID (from GET /documents/{id}/access)' })
  @ApiResponse({ status: 204, description: 'Rule removed' })
  @ApiResponse({ status: 400, description: 'Invalid id' })
  @ApiResponse({ status: 404, description: 'Document not found, or not a rule of this document' })
  async removeDocumentAccess(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('ruleId', ParseUUIDPipe) ruleId: string,
    @Req() req: Request,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<void> {
    await this.documentAccessService.removeRule(id, ruleId, actor, auditContextFromRequest(req));
  }

  @Post()
  @RequirePermission('documents:manage')
  @ApiOperation({ summary: 'Create and register a new document' })
  @ApiResponse({ status: 201, description: 'Document registered', type: DocumentEntity })
  async createDocument(@Body() dto: CreateDocumentDto, @CurrentUser() actor: AuthenticatedUser): Promise<DocumentEntity> {
    return this.documentsService.createDocument(dto, actor);
  }

  @Patch(':id')
  @RequirePermission('documents:manage')
  @ApiOperation({
    summary: 'Edit document metadata (§4.1, #105)',
    description:
      'Updates the title, author, date, and/or tags of an existing document. ' +
      'Enforces school-scoped permissions and writes an immutable hash-chained audit event.',
  })
  @ApiParam({ name: 'id', description: 'Document UUID' })
  @ApiResponse({ status: 200, description: 'Document metadata updated successfully', type: DocumentEntity })
  @ApiResponse({ status: 400, description: 'Invalid payload, empty title, or malformed date' })
  @ApiResponse({ status: 403, description: 'Forbidden: caller lacks documents:update in this school' })
  @ApiResponse({ status: 404, description: 'Document not found' })
  async updateDocument(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateDocumentDto,
    @Req() req: Request,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<DocumentEntity> {
    const auditContext = auditContextFromRequest(req);
    return this.documentsService.updateDocument(id, dto, actor, auditContext);
  }

  @Delete(':id')
  @RequirePermission('documents:manage')
  @ApiOperation({
    summary: 'Delete a document (soft delete) (§4.1, §9, #108)',
    description:
      'Logically deletes a document so it is no longer retrievable, searchable, or downloadable. ' +
      'Existing citations in chat answers reflect the source as unavailable. ' +
      'Restricted to platform administrators, school administrators, and staff holding documents:delete. ' +
      'Records an immutable hash-chained audit event.',
  })
  @ApiParam({ name: 'id', description: 'Document UUID' })
  @ApiResponse({ status: 200, description: 'Document soft-deleted' })
  @ApiResponse({ status: 403, description: 'Forbidden: caller lacks documents:delete in this school' })
  @ApiResponse({ status: 404, description: 'Document not found or already deleted' })
  async deleteDocument(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: Request,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<{ success: boolean; id: string; message: string }> {
    const auditContext = auditContextFromRequest(req);
    return this.documentsService.deleteDocument(id, actor, auditContext);
  }

  @Post(':id/replace')
  @RequirePermission('documents:manage')
  @UseInterceptors(FileInterceptor('file'))
  @ApiOperation({
    summary: 'Replace document with a new version (§4.1, §4.3, §5.2, #106)',
    description:
      'Uploads a replacement file for an existing document, creating a new incremented version (v2, v3, ...) ' +
      'with status pending and enqueues format-specific processing. Keeps previous versions intact for citations.',
  })
  @ApiConsumes('multipart/form-data')
  @ApiParam({ name: 'id', description: 'Document UUID' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        file: {
          type: 'string',
          format: 'binary',
          description: 'Replacement document or image file',
        },
      },
      required: ['file'],
    },
  })
  @ApiResponse({ status: 201, description: 'Document replaced with a new version', type: DocumentEntity })
  @ApiResponse({ status: 400, description: 'Missing file, unsupported format, or infected payload' })
  @ApiResponse({ status: 403, description: 'Forbidden: caller lacks documents:update in this school' })
  @ApiResponse({ status: 404, description: 'Document not found' })
  @ApiResponse({ status: 413, description: 'File exceeds maximum size' })
  async replaceDocument(
    @Param('id', ParseUUIDPipe) id: string,
    @UploadedFile() file: IUploadedFile,
    @Req() req: Request,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<DocumentEntity> {
    const auditContext = auditContextFromRequest(req);
    return this.documentsService.replaceDocumentVersion(id, file, actor, auditContext);
  }

  @Post(':id/versions')
  @RequirePermission('documents:manage')
  @UseInterceptors(FileInterceptor('file'))
  @ApiOperation({
    summary: 'Upload a new version for a document (REST alias for replace, #106)',
    description: 'Alias for POST /documents/:id/replace.',
  })
  @ApiConsumes('multipart/form-data')
  @ApiParam({ name: 'id', description: 'Document UUID' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        file: {
          type: 'string',
          format: 'binary',
          description: 'New document version file',
        },
      },
      required: ['file'],
    },
  })
  @ApiResponse({ status: 201, description: 'New version created', type: DocumentEntity })
  async createDocumentVersion(
    @Param('id', ParseUUIDPipe) id: string,
    @UploadedFile() file: IUploadedFile,
    @Req() req: Request,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<DocumentEntity> {
    const auditContext = auditContextFromRequest(req);
    return this.documentsService.replaceDocumentVersion(id, file, actor, auditContext);
  }

  @Post('spaces/:spaceId/validate-file')
  @RequirePermission('documents:manage')
  @UseInterceptors(FileInterceptor('file'))
  @ApiOperation({
    summary: 'Validate an uploaded file for ingestion (§5.2, #100, #150)',
    description:
      'Pre-ingestion validation: checks MIME type via magic bytes and deep container inspection ' +
      '(PDF, Word DOCX/DOC, PowerPoint PPTX/PPT, Excel XLSX/XLS, OpenDocument ODT/ODS/ODP, Text TXT/MD/CSV, and Images JPEG/PNG/HEIC), ' +
      'enforces configured max file size, scans for malware (EICAR & ClamAV), ' +
      'computes SHA-256 content checksum, and ensures no duplicate checksum exists in the target space.',
  })
  @ApiConsumes('multipart/form-data')
  @ApiParam({ name: 'spaceId', description: 'Target space UUID' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        file: {
          type: 'string',
          format: 'binary',
          description: 'Document or image file (PDF, Office, OpenDocument, Text/CSV/Markdown, or Image)',
        },
      },
      required: ['file'],
    },
  })
  @ApiResponse({ status: 200, description: 'File validated successfully', type: ValidatedFileEntity })
  @ApiResponse({ status: 400, description: 'Non-allowed type, infected file, or invalid payload' })
  @ApiResponse({ status: 404, description: 'Space not found' })
  @ApiResponse({ status: 409, description: 'Duplicate file in space' })
  @ApiResponse({ status: 413, description: 'Oversized file' })
  async validateFile(
    @Param('spaceId') spaceId: string,
    @UploadedFile() file: IUploadedFile,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<ValidatedFileEntity> {
    return this.documentsService.validateUploadedFile(spaceId, file, actor);
  }

  @Post('spaces/:spaceId/upload')
  @RequirePermission('documents:manage')
  @UseInterceptors(FileInterceptor('file'))
  @ApiOperation({
    summary: 'Upload a document to a space (§4.1, §6 Scalabilité, §9, #102, #150)',
    description:
      'Uploads a document (PDF, Word DOCX/DOC, PowerPoint PPTX/PPT, Excel XLSX/XLS, OpenDocument ODT/ODS/ODP, Text TXT/MD/CSV) ' +
      'into a space, creating the document and its first version with status pending, ' +
      'then pushes a format-specific processing job to the async queue. Enforces school access, format validation, ' +
      'size limit, antivirus scanning, and duplicate detection.',
  })
  @ApiConsumes('multipart/form-data')
  @ApiParam({ name: 'spaceId', description: 'Target space UUID' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        file: {
          type: 'string',
          format: 'binary',
          description: 'Document file (PDF, Office, OpenDocument, or Text)',
        },
        title: {
          type: 'string',
          description: 'Document title (optional, defaults to filename)',
        },
        author: {
          type: 'string',
          description: 'Author or lecturer name (optional)',
        },
        tags: {
          type: 'string',
          description: 'Comma-separated tags (optional)',
        },
      },
      required: ['file'],
    },
  })
  @ApiResponse({ status: 201, description: 'Document uploaded and queued for processing', type: DocumentEntity })
  @ApiResponse({ status: 400, description: 'Invalid format, image uploaded to document endpoint, infected, or invalid payload' })
  @ApiResponse({ status: 403, description: 'Insufficient rights or another school' })
  @ApiResponse({ status: 404, description: 'Space not found' })
  @ApiResponse({ status: 409, description: 'Duplicate file in space' })
  @ApiResponse({ status: 413, description: 'File exceeds maximum size' })
  async uploadPdf(
    @Param('spaceId') spaceId: string,
    @UploadedFile() file: IUploadedFile,
    @Body() dto: UploadDocumentDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<DocumentEntity> {
    const auditContext = auditContextFromRequest(req);
    return this.documentsService.uploadPdf(spaceId, file, dto, actor, auditContext);
  }

  @Post('spaces/:spaceId/upload-image')
  @RequirePermission('documents:manage')
  @UseInterceptors(FileInterceptor('file'))
  @ApiOperation({
    summary: 'Upload an image (JPEG, PNG, HEIC) to a space (§4.1, §9, #103)',
    description:
      'Uploads an image into a space for downstream OCR processing. Validates file format (magic bytes), ' +
      'enforces size limit, runs malware scan, converts HEIC to JPEG if needed, creates document and version 1 ' +
      'with status pending, and queues OCR processing.',
  })
  @ApiConsumes('multipart/form-data')
  @ApiParam({ name: 'spaceId', description: 'Target space UUID' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        file: {
          type: 'string',
          format: 'binary',
          description: 'Image file (JPEG, PNG, or HEIC)',
        },
        title: {
          type: 'string',
          description: 'Document title (optional, defaults to filename)',
        },
        author: {
          type: 'string',
          description: 'Author or photographer name (optional)',
        },
        tags: {
          type: 'string',
          description: 'Comma-separated tags (optional)',
        },
      },
      required: ['file'],
    },
  })
  @ApiResponse({ status: 201, description: 'Image uploaded and queued for OCR', type: DocumentEntity })
  @ApiResponse({ status: 400, description: 'Unsupported format, infected, or invalid payload' })
  @ApiResponse({ status: 403, description: 'Insufficient rights or another school' })
  @ApiResponse({ status: 404, description: 'Space not found' })
  @ApiResponse({ status: 409, description: 'Duplicate file in space' })
  @ApiResponse({ status: 413, description: 'File exceeds maximum size' })
  async uploadImage(
    @Param('spaceId') spaceId: string,
    @UploadedFile() file: IUploadedFile,
    @Body() dto: UploadDocumentDto,
    @CurrentUser() actor: AuthenticatedUser,
    @Req() req: Request,
  ): Promise<DocumentEntity> {
    const auditContext = auditContextFromRequest(req);
    return this.documentsService.uploadImage(spaceId, file, dto, actor, auditContext);
  }

  @Get(':id/download')
  @ApiOperation({
    summary: 'Download current version of a document (§4.3, §7, #104)',
    description:
      'Downloads the latest version of an authorized document with Content-Disposition: attachment. ' +
      'Supports HTTP range requests for resumable downloads.',
  })
  @ApiParam({ name: 'id', description: 'Document UUID' })
  @ApiQuery({ name: 'disposition', enum: ['attachment', 'inline'], required: false })
  @ApiResponse({ status: 200, description: 'File content' })
  @ApiResponse({ status: 206, description: 'Partial content (range request)' })
  @ApiResponse({ status: 403, description: 'Forbidden: caller lacks access to this document' })
  @ApiResponse({ status: 404, description: 'Document not found' })
  @ApiResponse({ status: 416, description: 'Range not satisfiable' })
  async downloadCurrentDocument(
    @Param('id', ParseUUIDPipe) id: string,
    @Query('disposition') disposition: 'attachment' | 'inline' | undefined,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<void> {
    await this.pipeDocumentStream({
      documentId: id,
      versionRef: 'latest',
      actor,
      rangeHeader: req.headers.range,
      disposition: disposition ?? 'attachment',
      res,
    });
  }

  @Get(':id/stream')
  @ApiOperation({
    summary: 'Stream current version of a document for viewer (§4.3, §7, #104)',
    description:
      'Streams the latest version of an authorized document with Content-Disposition: inline. ' +
      'Supports HTTP 206 range requests for page-by-page PDF / media rendering.',
  })
  @ApiParam({ name: 'id', description: 'Document UUID' })
  @ApiResponse({ status: 200, description: 'File content' })
  @ApiResponse({ status: 206, description: 'Partial content (range request)' })
  @ApiResponse({ status: 403, description: 'Forbidden: caller lacks access to this document' })
  @ApiResponse({ status: 404, description: 'Document not found' })
  @ApiResponse({ status: 416, description: 'Range not satisfiable' })
  async streamCurrentDocument(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<void> {
    await this.pipeDocumentStream({
      documentId: id,
      versionRef: 'latest',
      actor,
      rangeHeader: req.headers.range,
      disposition: 'inline',
      res,
    });
  }

  @Get(':id/versions')
  @RequirePermission('documents:manage')
  @ApiOperation({
    summary: 'List version history of a document (§4.5, #107)',
    description:
      'Returns the full version history of a document, ordered newest first. ' +
      'Includes version number, creation date, uploader, file size in bytes, checksum, and status. ' +
      'Accessible to platform admins, school admins, and staff with document-management rights in the space school. ' +
      'Mobile users without document-management rights cannot call this endpoint.',
  })
  @ApiParam({ name: 'id', description: 'Document UUID' })
  @ApiResponse({
    status: 200,
    description: 'Version history ordered newest first',
    type: [DocumentVersionItemEntity],
  })
  @ApiResponse({
    status: 403,
    description: 'Forbidden: caller lacks document-management rights in this school or is a mobile user',
  })
  @ApiResponse({ status: 404, description: 'Document not found' })
  async listDocumentVersions(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<DocumentVersionItemEntity[]> {
    return this.documentsService.listDocumentVersions(id, actor);
  }

  @Get(':id/versions/:version/download')
  @ApiOperation({
    summary: 'Download a specific version of a document (§4.3, §7, #104)',
    description:
      'Downloads a specific version (by version number, UUID, or "latest") with Content-Disposition: attachment. ' +
      'Managers may download any historical version; non-managers may download current versions or versions cited in their conversations.',
  })
  @ApiParam({ name: 'id', description: 'Document UUID' })
  @ApiParam({ name: 'version', description: 'Version number (e.g. 1) or version UUID or "latest"' })
  @ApiQuery({ name: 'disposition', enum: ['attachment', 'inline'], required: false })
  @ApiResponse({ status: 200, description: 'File content' })
  @ApiResponse({ status: 206, description: 'Partial content (range request)' })
  @ApiResponse({ status: 403, description: 'Forbidden: caller lacks access to this version' })
  @ApiResponse({ status: 404, description: 'Document or version not found' })
  @ApiResponse({ status: 416, description: 'Range not satisfiable' })
  async downloadDocumentVersion(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('version') version: string,
    @Query('disposition') disposition: 'attachment' | 'inline' | undefined,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<void> {
    await this.pipeDocumentStream({
      documentId: id,
      versionRef: version,
      actor,
      rangeHeader: req.headers.range,
      disposition: disposition ?? 'attachment',
      res,
    });
  }

  @Get(':id/versions/:version/stream')
  @ApiOperation({
    summary: 'Stream a specific version of a document for viewer (§4.3, §7, #104)',
    description:
      'Streams a specific version (by version number, UUID, or "latest") with Content-Disposition: inline and HTTP 206 range request support.',
  })
  @ApiParam({ name: 'id', description: 'Document UUID' })
  @ApiParam({ name: 'version', description: 'Version number (e.g. 1) or version UUID or "latest"' })
  @ApiResponse({ status: 200, description: 'File content' })
  @ApiResponse({ status: 206, description: 'Partial content (range request)' })
  @ApiResponse({ status: 403, description: 'Forbidden: caller lacks access to this version' })
  @ApiResponse({ status: 404, description: 'Document or version not found' })
  @ApiResponse({ status: 416, description: 'Range not satisfiable' })
  async streamDocumentVersion(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('version') version: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<void> {
    await this.pipeDocumentStream({
      documentId: id,
      versionRef: version,
      actor,
      rangeHeader: req.headers.range,
      disposition: 'inline',
      res,
    });
  }

  private async pipeDocumentStream(options: {
    documentId: string;
    versionRef: string;
    actor: AuthenticatedUser;
    rangeHeader?: string;
    disposition: 'attachment' | 'inline';
    res: Response;
  }): Promise<void> {
    const { res, ...serviceOpts } = options;
    try {
      const { stream, statusCode, headers } =
        await this.documentsService.getDocumentVersionStream(serviceOpts);

      res.status(statusCode);
      for (const [key, value] of Object.entries(headers)) {
        res.setHeader(key, value);
      }

      res.on('close', () => {
        stream.destroy();
      });

      stream.on('error', (err) => {
        if (!res.headersSent) {
          res.status(HttpStatus.INTERNAL_SERVER_ERROR).end();
        }
        stream.destroy(err);
      });

      stream.pipe(res);
    } catch (err) {
      if (err instanceof RangeNotSatisfiableException) {
        res.setHeader('Content-Range', `bytes */${err.totalSize}`);
        res.status(HttpStatus.REQUESTED_RANGE_NOT_SATISFIABLE).json({
          statusCode: HttpStatus.REQUESTED_RANGE_NOT_SATISFIABLE,
          message: 'Requested range not satisfiable',
        });
        return;
      }
      throw err;
    }
  }
}
