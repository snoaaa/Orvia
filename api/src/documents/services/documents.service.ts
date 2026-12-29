import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException, Optional } from '@nestjs/common';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import { type DocumentVersionStatus, Prisma } from '@prisma/client';
import type { AuthenticatedUser } from '../../auth/types/authenticated-user.js';
import { assertSchoolAccess, canInSchool, schoolIdFilter } from '../../auth/utils/school-scope.util.js';
import { buildVisibilityContext, buildVisibleSpacesWhere } from '../utils/space-visibility.util.js';
import { PrismaService } from '../../database/prisma.service.js';
import { STORAGE_SERVICE } from '../../storage/storage.constants.js';
import { StorageService } from '../../storage/storage.service.js';
import { buildDocumentStorageKey } from '../../storage/utils/storage-key.util.js';
import type { CreateDocumentDto, CreateSpaceDto, ListDocumentsQueryDto, ListSpacesQueryDto, OfflineEstimateQueryDto, UpdateDocumentDto, UpdateSpaceDto, UploadDocumentDto } from '../dto/index.js';
import {
  DocumentEntity,
  DocumentProcessingStatusEntity,
  ProcessingJobEntity,
  DocumentVersionItemEntity,
  DocumentVersionUploaderEntity,
  OfflineEstimateEntity,
  PaginatedDocumentsEntity,
  PaginatedSpacesEntity,
  RetryVersionResultEntity,
  SpaceEntity,
  ValidatedFileEntity,
} from '../entities/index.js';
import type { UploadedFile } from '../interfaces/index.js';
import { DocumentMapper, SpaceMapper } from '../mappers/index.js';
import { ACTIVE_DOCUMENT, ACTIVE_SPACE } from '../utils/active-space.util.js';
import { formatContentDispositionFilename, parseHttpRange } from '../utils/http-range.util.js';
import { AVAILABLE_STATUS, normalizeTags, parseTags, tagWhere } from '../utils/document-filters.util.js';
import { ACCESS_SUMMARY_INCLUDE, accessSummaryOf } from '../utils/document-access-summary.util.js';
import {
  MAX_OFFLINE_ESTIMATE_DOCUMENTS,
  OFFLINE_ESTIMATE_CONCURRENCY,
  mapWithConcurrency,
  summarizeOfflineEstimate,
  type OfflineEstimateDocument,
} from '../utils/offline-estimate.util.js';
import { isDocumentVisibleTo, versionFiltersWhere, visibleDocumentsWhere } from '../utils/document-visibility.util.js';
import { determineInitialProcessingStep, isImageMimeType } from '../utils/magic-bytes.util.js';
import { AuditEvents } from '../../audit/builders/audit-events.builder.js';
import { AuditAction } from '../../audit/constants/audit-events.constants.js';
import { AuditService } from '../../audit/services/audit.service.js';
import { type AuditRequestContext, SYSTEM_AUDIT_CONTEXT } from '../../audit/utils/audit-request-context.util.js';
import { FileValidationService } from './file-validation.service.js';
import { ImageConversionService } from './image-conversion.service.js';
import { ProcessingQueueService } from './processing-queue.service.js';
import {
  DocumentOutboxDispatcher,
  DocumentOutboxService,
  normalizeLanguageHint,
  type RagAccessTargetType,
} from '../outbox/index.js';

/** 403 message when a document of the reader's school is not published to them (#109). */
const NOT_PUBLISHED_TO_YOU = 'This document is not published to your school, role, class, group or account';

/** Column size of `spaces.name` and `documents.title`/`author`/`tags` (VARCHAR(191)). */
const SPACE_NAME_COLUMN_LENGTH = 191;
const DOCUMENT_FIELD_COLUMN_LENGTH = 191;
const DOCUMENT_MAX_TAGS = 10;

const spaceNameTakenMessage = (name: string) => `A space named '${name}' already exists in this school`;

@Injectable()
export class DocumentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly fileValidationService: FileValidationService,
    @Inject(STORAGE_SERVICE) private readonly storageService: StorageService,
    private readonly processingQueueService: ProcessingQueueService,
    private readonly imageConversionService: ImageConversionService,
    private readonly audit: AuditService,
    @Optional() private readonly outbox?: DocumentOutboxService,
    @Optional() private readonly outboxDispatcher?: DocumentOutboxDispatcher,
  ) {}

  /**
   * The documents the caller may see (#111): platform admins every document; document managers every
   * document of their schools, any status; other readers only documents published to them with an
   * available version (see visibleDocumentsWhere). Deleted documents are never listed.
   * Optional filters combine with AND: space, title search, whole tags, status and file type of the
   * current version. Paginated with the shared `page`/`limit` contract (`limit` capped at 100) and
   * ordered `created_at DESC, id DESC`, so pages stay stable when two documents share a timestamp.
   */
  async findAllDocuments(
    actor: AuthenticatedUser,
    query?: ListDocumentsQueryDto,
  ): Promise<PaginatedDocumentsEntity> {
    const page = Math.max(1, query?.page ?? 1);
    const limit = Math.min(100, Math.max(1, query?.limit ?? 10));
    const skip = (page - 1) * limit;

    const schoolId = schoolIdFilter(actor, 'documents:read');
    const visible = visibleDocumentsWhere(actor);
    const versionFilters = versionFiltersWhere(actor, query?.status, query?.type);
    const conditions: Prisma.DocumentWhereInput[] = [
      ACTIVE_DOCUMENT,
      ...(schoolId ? [{ space: { ...ACTIVE_SPACE, schoolId } }] : []),
      ...(visible ? [visible] : []),
      ...(query?.spaceId ? [{ spaceId: query.spaceId }] : []),
      ...(query?.q ? [{ title: { contains: query.q } }] : []),
      ...(query?.tags ?? []).map(tagWhere),
      ...(versionFilters ? [versionFilters] : []),
    ];
    const where: Prisma.DocumentWhereInput = { AND: conditions };

    const [total, docs] = await Promise.all([
      this.prisma.document.count({ where }),
      this.prisma.document.findMany({
        where,
        include: {
          currentVersion: true,
          space: { select: { schoolId: true } },
          // #112: the latest available version, which is what readers see as the current one.
          versions: { where: { status: 'available' }, orderBy: { versionNo: 'desc' }, take: 1 },
          access: ACCESS_SUMMARY_INCLUDE,
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip,
        take: limit,
      }),
    ]);

    const totalPages = Math.ceil(total / limit) || 1;

    return new PaginatedDocumentsEntity({
      // #112: readers never see processing states. For a document they do not manage, their current version
      // is the latest available one (a replacement still in processing stays invisible to them).
      data: docs.map(({ space, currentVersion, versions: [latestAvailable], access, ...d }) =>
        canInSchool(actor, 'documents:manage', space.schoolId)
          ? // #277: only managers learn who else can see the document.
            DocumentMapper.toEntity(d, currentVersion, { accessSummary: accessSummaryOf(access ?? [], latestAvailable != null) })
          : DocumentMapper.toEntity(d, latestAvailable ?? null, { forReader: true }),
      ),
      total,
      page,
      limit,
      totalPages,
    });
  }

  /**
   * What keeping spaces offline would download (#287): for every document the caller can read and that has an
   * available version, the size of that version's file as measured in storage. Visibility is the one of
   * `findAllDocuments`. Totals are per space; the documents themselves are returned for `spaceId` only.
   * At most MAX_OFFLINE_ESTIMATE_DOCUMENTS documents are measured (newest first); `truncated` says when more exist.
   * A file that cannot be measured has `sizeBytes: null` and is counted in `unknownSizeCount`.
   */
  async getOfflineEstimate(actor: AuthenticatedUser, query?: OfflineEstimateQueryDto): Promise<OfflineEstimateEntity> {
    const schoolId = schoolIdFilter(actor, 'documents:read');
    const visible = visibleDocumentsWhere(actor);
    const baseAnd: Prisma.DocumentWhereInput[] = [
      ACTIVE_DOCUMENT,
      ...(schoolId ? [{ space: { ...ACTIVE_SPACE, schoolId } }] : []),
      ...(visible ? [visible] : []),
      { versions: { some: { status: AVAILABLE_STATUS } } },
    ];
    const select = {
      id: true,
      spaceId: true,
      title: true,
      space: { select: { name: true } },
      versions: {
        where: { status: AVAILABLE_STATUS },
        orderBy: { versionNo: 'desc' as const },
        take: 1,
        select: { id: true, versionNo: true, mimeType: true, storageKey: true },
      },
    };
    const orderBy = [{ createdAt: 'desc' as const }, { id: 'desc' as const }];

    const rows = await this.prisma.document.findMany({
      where: { AND: baseAnd },
      select,
      orderBy,
      take: MAX_OFFLINE_ESTIMATE_DOCUMENTS + 1,
    });

    const truncated = rows.length > MAX_OFFLINE_ESTIMATE_DOCUMENTS;
    const measure = (items: typeof rows): Promise<OfflineEstimateDocument[]> =>
      mapWithConcurrency(
        items.slice(0, MAX_OFFLINE_ESTIMATE_DOCUMENTS).filter((row) => row.versions.length > 0),
        OFFLINE_ESTIMATE_CONCURRENCY,
        async (row) => {
          const [version] = row.versions;
          let sizeBytes: number | null = null;
          try {
            sizeBytes = (await this.storageService.getMetadata(version.storageKey)).size;
          } catch {
            // Missing or unreadable file: reported as unknown rather than failing the whole estimate.
          }
          return {
            documentId: row.id,
            spaceId: row.spaceId,
            spaceName: row.space.name,
            title: row.title,
            versionId: version.id,
            versionNo: version.versionNo,
            mimeType: version.mimeType,
            sizeBytes,
          };
        },
      );

    const documents = await measure(rows);
    let spaceDocuments: OfflineEstimateDocument[] = [];
    if (query?.spaceId) {
      if (!truncated) {
        spaceDocuments = documents.filter((d) => d.spaceId === query.spaceId);
      } else {
        // Measure the requested space directly when the school-wide summary hit the cap so its docs aren't dropped.
        const spaceRows = await this.prisma.document.findMany({
          where: { AND: [...baseAnd, { spaceId: query.spaceId }] },
          select,
          orderBy,
          take: MAX_OFFLINE_ESTIMATE_DOCUMENTS + 1,
        });
        spaceDocuments = await measure(spaceRows);
      }
    }

    return new OfflineEstimateEntity({
      spaces: summarizeOfflineEstimate(documents),
      documents: spaceDocuments,
      truncated,
    });
  }

  /**
   * Processing status of a document (#112, document managers only): the current version's status, its failure
   * reason and when it changed, and the history of its processing jobs, oldest first.
   */
  async getProcessingStatus(id: string, actor: AuthenticatedUser): Promise<DocumentProcessingStatusEntity> {
    const doc = await this.findDocumentInScope(id, actor, 'documents:manage');
    const current = doc.currentVersionId
      ? await this.prisma.documentVersion.findUnique({ where: { id: doc.currentVersionId } })
      : null;
    const jobs = current
      ? await this.prisma.processingJob.findMany({ where: { versionId: current.id }, orderBy: { createdAt: 'asc' } })
      : [];
    return new DocumentProcessingStatusEntity({
      documentId: doc.id,
      currentVersion: current
        ? {
            id: current.id,
            versionNo: current.versionNo,
            status: current.status,
            statusError: current.statusError,
            statusChangedAt: current.statusChangedAt,
          }
        : null,
      steps: jobs.map(
        (j) =>
          new ProcessingJobEntity({
            id: j.id,
            versionId: j.versionId,
            step: j.step,
            status: j.status,
            error: j.error,
            durationMs: j.durationMs,
            ocrConfidence: j.ocrConfidence,
            pageCount: j.pageCount,
            chunkCount: j.chunkCount,
            createdAt: j.createdAt,
            updatedAt: j.updatedAt,
          }),
      ),
    });
  }

  /**
   * Retries processing for a failed document version by version UUID (#235).
   * Atomically resets `error -> pending`, creates a fresh `ProcessingJob`, and enqueues
   * a transactional `version.retried` outbox event for the RAG worker.
   */
  async retryDocumentVersion(versionId: string, actor: AuthenticatedUser): Promise<RetryVersionResultEntity> {
    return this.executeVersionRetry(versionId, actor, { requireErrorStatus: true });
  }

  /**
   * Retries processing for the current failed version of a document (#235).
   */
  async retryCurrentDocumentVersion(documentId: string, actor: AuthenticatedUser): Promise<RetryVersionResultEntity> {
    const doc = await this.findDocumentInScope(documentId, actor, 'documents:manage');
    if (!doc.currentVersionId) {
      throw new NotFoundException(`Document with ID ${documentId} has no uploaded version to retry`);
    }
    return this.executeVersionRetry(doc.currentVersionId, actor, { requireErrorStatus: true });
  }

  /**
   * Admin on-demand reindex of any active document version regardless of status (#238).
   */
  async reindexDocumentVersion(versionId: string, actor: AuthenticatedUser): Promise<RetryVersionResultEntity> {
    return this.executeVersionRetry(versionId, actor, {
      requireErrorStatus: false,
      actionOverride: 'reindex',
    });
  }

  /**
   * Admin on-demand reindex of a document's current version (#238).
   */
  async reindexCurrentDocumentVersion(documentId: string, actor: AuthenticatedUser): Promise<RetryVersionResultEntity> {
    const doc = await this.findDocumentInScope(documentId, actor, 'documents:manage');
    if (!doc.currentVersionId) {
      throw new NotFoundException(`Document with ID ${documentId} has no uploaded version to reindex`);
    }
    return this.executeVersionRetry(doc.currentVersionId, actor, {
      requireErrorStatus: false,
      actionOverride: 'reindex',
    });
  }

  private async executeVersionRetry(
    versionId: string,
    actor: AuthenticatedUser,
    options: { requireErrorStatus: boolean; actionOverride?: 'index' | 'reindex' } = { requireErrorStatus: true },
  ): Promise<RetryVersionResultEntity> {
    const result = await this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Array<{ id: string; documentId: string; status: string }>>`
        SELECT id, document_id AS documentId, status FROM document_versions WHERE id = ${versionId} FOR UPDATE`;
      if (locked.length === 0) {
        throw new NotFoundException(`Document version ${versionId} not found`);
      }

      const version = await tx.documentVersion.findUnique({
        where: { id: versionId },
        include: {
          document: {
            include: {
              space: {
                select: {
                  id: true,
                  schoolId: true,
                  language: true,
                  deletedAt: true,
                  school: { select: { status: true } },
                },
              },
              access: {
                orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
                select: { targetType: true, targetId: true },
              },
            },
          },
        },
      });
      if (!version || version.document.deletedAt !== null || version.document.space.deletedAt !== null) {
        throw new NotFoundException(`Document version ${versionId} not found`);
      }

      assertSchoolAccess(actor, 'documents:manage', version.document.space.schoolId);

      if (version.document.space.school?.status?.toLowerCase() === 'deactivated') {
        throw new BadRequestException('Cannot retry document processing in a deactivated school');
      }
      if (options.requireErrorStatus && version.status !== 'error') {
        throw new ConflictException(`Only versions in 'error' status can be retried (current status: '${version.status}')`);
      }
      const previousStatus = version.status;

      const now = new Date();
      await tx.documentVersion.update({
        where: { id: versionId },
        data: {
          status: 'pending',
          statusError: null,
          statusChangedAt: now,
          pageCount: 0,
        },
      });

      const processingJobId = randomUUID();
      await tx.processingJob.create({
        data: {
          id: processingJobId,
          versionId: version.id,
          step: determineInitialProcessingStep(version.mimeType),
          status: 'pending',
          startedAt: now,
          durationMs: 0,
          ocrConfidence: 1.0,
          pageCount: 0,
          chunkCount: 0,
        },
      });

      let outboxEventId: string | null = null;
      if (this.outbox) {
        const outboxRow = await this.outbox.recordLifecycleEvent(tx, {
          eventType: options.actionOverride === 'reindex' ? 'version.replaced' : 'version.retried',
          actionOverride: options.actionOverride,
          schoolId: version.document.space.schoolId,
          spaceId: version.document.spaceId,
          documentId: version.documentId,
          versionId: version.id,
          versionNo: version.versionNo,
          storageKey: version.storageKey,
          mimeType: version.mimeType,
          checksum: version.checksum,
          languageHint: normalizeLanguageHint(version.document.space.language),
          accessRules: version.document.access.map((rule) => ({
            type: rule.targetType as RagAccessTargetType,
            targetId: rule.targetId,
          })),
        });
        outboxEventId = outboxRow.id;
      }

      return new RetryVersionResultEntity({
        documentId: version.documentId,
        versionId: version.id,
        from: previousStatus,
        status: 'pending',
        statusChangedAt: now,
        processingJobId,
        outboxEventId,
      });
    });

    void this.outboxDispatcher?.notifyPendingEvents();

    return result;
  }

  /**
   * Document details. Document managers of its school see any document; other readers only a document
   * published to them (#109), otherwise 403.
   */
  async findDocumentById(id: string, actor: AuthenticatedUser): Promise<DocumentEntity> {
    const doc = await this.prisma.document.findFirst({
      where: { id, ...ACTIVE_DOCUMENT },
      include: {
        space: { select: { schoolId: true, language: true } },
        access: ACCESS_SUMMARY_INCLUDE,
        versions: { where: { status: 'available' }, take: 1, select: { id: true } },
      },
    });
    if (!doc) {
      throw new NotFoundException(`Document with ID ${id} not found`);
    }
    assertSchoolAccess(actor, 'documents:read', doc.space.schoolId);

    const isManager = canInSchool(actor, 'documents:manage', doc.space.schoolId);
    if (!isManager && !(await isDocumentVisibleTo(this.prisma, actor, doc.id))) {
      throw new ForbiddenException(NOT_PUBLISHED_TO_YOU);
    }
    const { space: _space, access, versions, ...rest } = doc;
    if (!isManager) {
      // #112: like the list, a reader's current version is the latest available one, without the failure reason.
      const latestAvailable = await this.prisma.documentVersion.findFirst({
        where: { documentId: doc.id, status: 'available' },
        orderBy: { versionNo: 'desc' },
      });
      return DocumentMapper.toEntity(rest, latestAvailable, { forReader: true });
    }
    const currentVersion = doc.currentVersionId
      ? await this.prisma.documentVersion.findUnique({ where: { id: doc.currentVersionId } })
      : null;
    return DocumentMapper.toEntity(rest, currentVersion, {
      accessSummary: accessSummaryOf(access ?? [], (versions?.length ?? 0) > 0),
    });
  }

  /** Loads a document and throws 403 unless `actor` has `permission` in the school of its space. */
  private async findDocumentInScope(id: string, actor: AuthenticatedUser, permission: string) {
    const doc = await this.prisma.document.findFirst({
      where: { id, ...ACTIVE_DOCUMENT },
      include: { space: { select: { schoolId: true, language: true } } },
    });
    if (!doc) {
      throw new NotFoundException(`Document with ID ${id} not found`);
    }
    assertSchoolAccess(actor, permission, doc.space.schoolId);
    return doc;
  }

  async createDocument(dto: CreateDocumentDto, actor: AuthenticatedUser): Promise<DocumentEntity> {
    const id = randomUUID();
    const data = DocumentMapper.fromDtoToCreateInput(dto, id);
    const created = await this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Array<{ id: string; deletedAt: Date | null }>>`
        SELECT id, deleted_at AS deletedAt FROM spaces WHERE id = ${dto.spaceId} FOR UPDATE
      `;
      const space = await tx.space.findFirst({
        where: { id: dto.spaceId, ...ACTIVE_SPACE },
        select: { schoolId: true },
      });
      if (!space || (locked[0] && locked[0].deletedAt !== null)) {
        throw new NotFoundException(`Space with ID ${dto.spaceId} not found`);
      }
      assertSchoolAccess(actor, 'documents:manage', space.schoolId);
      return tx.document.create({ data });
    });
    return DocumentMapper.toEntity(created);
  }

  /**
   * Updates metadata (title, author, date, tags) of an existing document (§4.1, #105).
   * Enforces school access, validates inputs, and records an immutable hash-chained audit event.
   */
  async updateDocument(
    id: string,
    dto: UpdateDocumentDto,
    actor: AuthenticatedUser,
    auditContext?: AuditRequestContext,
  ): Promise<DocumentEntity> {
    const doc = await this.findDocumentInScope(id, actor, 'documents:manage');

    if (dto.title !== undefined && dto.title.trim().length === 0) {
      throw new BadRequestException('Document title cannot be empty');
    }

    let parsedDate: Date | undefined;
    if (dto.date !== undefined) {
      parsedDate = new Date(dto.date);
      if (isNaN(parsedDate.getTime())) {
        throw new BadRequestException('Invalid date format for document date');
      }
    }

    const trimmedTitle = dto.title !== undefined ? dto.title.trim() : undefined;
    const trimmedAuthor = dto.author !== undefined ? dto.author.trim() : undefined;
    const trimmedTags = dto.tags !== undefined ? normalizeTags(dto.tags) : undefined;

    // Detect actual changes for the audit trail
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    if (trimmedTitle !== undefined && trimmedTitle !== doc.title) {
      changes.title = { from: doc.title, to: trimmedTitle };
    }
    if (trimmedAuthor !== undefined && trimmedAuthor !== doc.author) {
      changes.author = { from: doc.author, to: trimmedAuthor };
    }
    if (trimmedTags !== undefined && trimmedTags !== doc.tags) {
      changes.tags = { from: doc.tags, to: trimmedTags };
    }
    if (parsedDate !== undefined && parsedDate.toISOString() !== doc.createdAt.toISOString()) {
      changes.date = { from: doc.createdAt.toISOString(), to: parsedDate.toISOString() };
    }

    const [updated, currentVersion] = await Promise.all([
      this.prisma.document.update({
        where: { id },
        data: {
          ...(trimmedTitle !== undefined && { title: trimmedTitle }),
          ...(trimmedAuthor !== undefined && { author: trimmedAuthor }),
          ...(trimmedTags !== undefined && { tags: trimmedTags }),
          ...(parsedDate !== undefined && { createdAt: parsedDate }),
        },
      }),
      this.prisma.documentVersion.findFirst({
        where: { documentId: id },
        orderBy: { versionNo: 'desc' },
      }),
    ]);

    // Record audit event if any field changed
    if (Object.keys(changes).length > 0) {
      await this.audit.record(
        AuditEvents.documentUpdated(
          {
            documentId: id,
            spaceId: doc.spaceId,
            schoolId: doc.space.schoolId,
            actor: { userId: actor.id, role: actor.role, schoolId: actor.schoolId },
            changes,
          },
          auditContext ?? SYSTEM_AUDIT_CONTEXT,
        ),
      );
    }

    return DocumentMapper.toEntity(updated, currentVersion);
  }

  /**
   * Soft-deletes a document (§4.1, §9, #108):
   * 1. Validates document exists, is not already deleted, and caller has `documents:delete` rights in the space school.
   * 2. Sets `deletedAt = new Date()`.
   * 3. Excludes its versions/chunks from retrieval: any download or stream attempts will throw 404.
   * 4. Past answers that cited this document will show the reference as unavailable (Issue #127).
   * 5. Records an immutable hash-chained audit event (`document_deleted`).
   */
  async deleteDocument(
    id: string,
    actor: AuthenticatedUser,
    auditContext?: AuditRequestContext,
  ): Promise<{ success: boolean; id: string; message: string }> {
    const doc = await this.findDocumentInScope(id, actor, 'documents:manage');

    const deletedAt = new Date();
    await this.prisma.$transaction(async (tx) => {
      const lockedDoc = await tx.$queryRaw<Array<{ id: string; deletedAt: Date | null }>>`
        SELECT id, deleted_at AS deletedAt FROM documents WHERE id = ${doc.id} FOR UPDATE
      `;
      if (lockedDoc.length === 0 || lockedDoc[0].deletedAt !== null) {
        throw new NotFoundException(`Document with ID ${id} not found`);
      }

      const versionsCount = await tx.documentVersion.count({
        where: { documentId: doc.id },
      });
      const lifecycle = await this.outbox?.loadDocumentLifecycleContext(tx, doc.id);

      await tx.document.update({
        where: { id: doc.id },
        data: { deletedAt },
      });

      if (this.outbox) {
        await this.outbox.recordLifecycleEvent(tx, {
          eventType: 'document.deleted',
          schoolId: doc.space.schoolId,
          spaceId: doc.spaceId,
          documentId: doc.id,
          versionId: lifecycle?.version?.id ?? null,
          versionNo: lifecycle?.version?.versionNo ?? null,
          storageKey: lifecycle?.version?.storageKey ?? null,
          mimeType: lifecycle?.version?.mimeType ?? null,
          checksum: lifecycle?.version?.checksum ?? null,
          languageHint: lifecycle?.languageHint ?? doc.space.language ?? null,
          accessRules: [],
        });
      }

      await this.audit.record(
        AuditEvents.documentDeleted(
          {
            documentId: doc.id,
            spaceId: doc.spaceId,
            schoolId: doc.space.schoolId,
            title: doc.title,
            versionsCount,
            actor: { userId: actor.id, role: actor.role, schoolId: actor.schoolId },
          },
          auditContext ?? SYSTEM_AUDIT_CONTEXT,
        ),
        tx,
      );
    });

    void this.outboxDispatcher?.notifyPendingEvents();

    return {
      success: true,
      id: doc.id,
      message: 'Document successfully soft-deleted',
    };
  }

  /**
   * Replaces an existing document with a new uploaded version (§4.1, §4.3, §5.2, #106):
   * 1. Verifies document exists, is not soft-deleted, and caller has `documents:update` rights in the space's school.
   * 2. Runs pre-ingestion validation (magic bytes, size, malware check, space duplicate check with allowDuplicates=true so content can update).
   * 3. Converts HEIC to JPEG if needed via `ImageConversionService`.
   * 4. Queries latest `versionNo` and increments by 1 (`v2`, `v3`, ...).
   * 5. Atomically saves file to storage via `StorageService`.
   * 6. Atomically creates new `DocumentVersion` (status: 'pending') and `ProcessingJob` in DB, updating document `updatedAt`.
   * 7. Enqueues background job to `ProcessingQueueService` for format-specific ingestion / chunking.
   * 8. Records immutable audit event `document_replaced`.
   * 9. Returns `DocumentEntity` with `currentVersion` pointing to the new version.
   * 10. Cleans up storage if DB transaction fails.
   */
  async replaceDocumentVersion(
    documentId: string,
    file: UploadedFile,
    actor: AuthenticatedUser,
    auditContext?: AuditRequestContext,
  ): Promise<DocumentEntity> {
    const doc = await this.findDocumentInScope(documentId, actor, 'documents:manage');

    if (!file || !file.buffer || file.buffer.length === 0) {
      throw new BadRequestException('A replacement file must be uploaded under the "file" field');
    }

    // Pre-ingestion validation (magic-bytes, size limit, antivirus scanning)
    // Note: allowDuplicates=true allows re-uploading an amended file without collision false-positives
    const validated = await this.fileValidationService.validateFile({
      buffer: file.buffer,
      originalName: file.originalname,
      declaredMimeType: file.mimetype,
      spaceId: doc.spaceId,
      allowDuplicates: true,
    });

    // Prepare buffer & extension (e.g. converts HEIC/HEIF to JPEG for OCR)
    const isImage = isImageMimeType(validated.mimeType);
    let finalBuffer = file.buffer;
    let finalMimeType = validated.mimeType;
    let finalExtension = validated.extension;

    if (validated.mimeType === 'image/heic' || validated.mimeType === 'image/heif') {
      const prepared = await this.imageConversionService.prepareImageForOcr(
        file.buffer,
        validated.mimeType,
      );
      finalBuffer = prepared.buffer;
      finalMimeType = prepared.mimeType;
      finalExtension = prepared.extension;
    }

    const versionId = randomUUID();
    const jobId = randomUUID();
    const step = determineInitialProcessingStep(finalMimeType);
    let savedStorageKey: string | null = null;

    // Serialize concurrent replacements per document with FOR UPDATE so versionNo and storageKey never collide (no P2034).
    try {
      const { updatedDoc, createdVersion, nextVersionNo, storageKey } = await this.prisma.$transaction(
        async (tx) => {
          const lockedDoc = await tx.$queryRaw<Array<{ id: string; deletedAt: Date | null }>>`
            SELECT id, deleted_at AS deletedAt FROM documents WHERE id = ${documentId} FOR UPDATE
          `;
          if (lockedDoc.length === 0 || lockedDoc[0].deletedAt !== null) {
            throw new NotFoundException(`Document with ID ${documentId} not found`);
          }

          const latestVersion = await tx.documentVersion.findFirst({
            where: { documentId },
            orderBy: { versionNo: 'desc' },
            select: { versionNo: true },
          });
          const versionNo = (latestVersion?.versionNo ?? 0) + 1;
          const key = buildDocumentStorageKey({
            spaceId: doc.spaceId,
            documentId,
            version: versionNo,
            extension: finalExtension,
          });

          await this.storageService.save(key, finalBuffer);
          savedStorageKey = key;

          const ver = await tx.documentVersion.create({
            data: {
              id: versionId,
              documentId,
              versionNo,
              storageKey: key,
              mimeType: finalMimeType,
              checksum: validated.checksum,
              status: 'pending',
              pageCount: isImage ? 1 : 0,
            },
          });

          await tx.processingJob.create({
            data: {
              id: jobId,
              versionId,
              step,
              status: 'pending',
              durationMs: 0,
              ocrConfidence: 1.0,
              pageCount: isImage ? 1 : 0,
              chunkCount: 0,
            },
          });

          const docRecord = await tx.document.update({
            where: { id: documentId },
            data: {
              updatedAt: new Date(),
              currentVersionId: versionId, // #111: the new version becomes the current one
            },
          });

          if (this.outbox) {
            const accessRules = await tx.documentAccess.findMany({
              where: { documentId },
              select: { targetType: true, targetId: true },
              orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            });
            await this.outbox.recordLifecycleEvent(tx, {
              eventType: 'version.replaced',
              schoolId: doc.space.schoolId,
              spaceId: doc.spaceId,
              documentId,
              versionId,
              versionNo,
              storageKey: key,
              mimeType: finalMimeType,
              checksum: validated.checksum,
              languageHint: doc.space.language ?? null,
              accessRules: accessRules.map((rule) => ({
                type: rule.targetType as RagAccessTargetType,
                targetId: rule.targetId,
              })),
            });
          }

          return {
            updatedDoc: docRecord,
            createdVersion: ver,
            nextVersionNo: versionNo,
            storageKey: key,
          };
        },
      );

      // Dispatch background processing job after DB commit
      this.processingQueueService.enqueueJob({
        jobId,
        versionId,
        documentId,
        spaceId: doc.spaceId,
        storageKey,
        mimeType: finalMimeType,
        targetStep: step,
      });

      // Write audit entry
      await this.audit.record(
        AuditEvents.documentReplaced(
          {
            documentId,
            spaceId: doc.spaceId,
            schoolId: doc.space.schoolId,
            versionNo: nextVersionNo,
            versionId,
            checksum: validated.checksum,
            mimeType: finalMimeType,
            actor: { userId: actor.id, role: actor.role, schoolId: actor.schoolId },
          },
          auditContext ?? SYSTEM_AUDIT_CONTEXT,
        ),
      );

      void this.outboxDispatcher?.notifyPendingEvents();

      return DocumentMapper.toEntity(updatedDoc, createdVersion);
    } catch (err) {
      if (savedStorageKey) {
        await this.storageService.delete(savedStorageKey).catch(() => {});
      }
      throw err;
    }
  }

  /**
   * Where clause of the spaces `actor` may see (#99, rule in `space-visibility.util.ts`). The groups of the
   * caller are loaded only when a non-manager assignment needs them.
   */
  private visibleSpacesWhere(
    actor: AuthenticatedUser,
    filters: { schoolId?: string; search?: string } = {},
  ): Prisma.SpaceWhereInput {
    return buildVisibleSpacesWhere(buildVisibilityContext(actor), filters);
  }

  /**
   * Spaces the caller may see (§4.7, #99), optionally filtered by `schoolId` and `search` (name), paginated with
   * the shared `page`/`limit` contract and ordered alphabetically (stable id tie-breaker).
   */
  async findAllSpaces(actor: AuthenticatedUser, query?: ListSpacesQueryDto): Promise<PaginatedSpacesEntity> {
    const page = Math.max(1, query?.page ?? 1);
    const limit = Math.min(100, Math.max(1, query?.limit ?? 10));
    const skip = (page - 1) * limit;

    const where = this.visibleSpacesWhere(actor, { schoolId: query?.schoolId, search: query?.search });

    const [total, spaces] = await Promise.all([
      this.prisma.space.count({ where }),
      this.prisma.space.findMany({
        where,
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        skip,
        take: limit,
      }),
    ]);

    const totalPages = Math.ceil(total / limit) || 1;

    return new PaginatedSpacesEntity({
      data: spaces.map((s) => SpaceMapper.toEntity(s)),
      total,
      page,
      limit,
      totalPages,
    });
  }

  /**
   * POST /documents/spaces (§4.1, #97): the school is always explicit. 403 outside the schools where
   * the caller holds `spaces:create` (or `documents:manage`), 404 for an unknown school, 409 if the
   * school already has a space with this name. Records `space_created`.
   */
  async createSpace(
    dto: CreateSpaceDto,
    actor: AuthenticatedUser,
    auditContext: AuditRequestContext = SYSTEM_AUDIT_CONTEXT,
  ): Promise<SpaceEntity> {
    assertSchoolAccess(actor, 'spaces:create', dto.schoolId);

    const school = await this.prisma.school.findUnique({
      where: { id: dto.schoolId },
      select: { id: true, status: true },
    });
    if (!school) {
      throw new NotFoundException(`School with ID ${dto.schoolId} not found`);
    }
    if (school.status?.toLowerCase() === 'deactivated') {
      throw new BadRequestException('Cannot create a space in a deactivated school');
    }
    await this.assertSpaceNameIsFree(dto.schoolId, dto.name);

    const data = SpaceMapper.fromDtoToCreateInput(dto, randomUUID(), dto.schoolId);
    let created;
    try {
      created = await this.prisma.$transaction(async (tx) => {
        const inserted = await tx.space.create({ data });
        await this.audit.record(
          AuditEvents.spaceCreated(
            {
              spaceId: inserted.id,
              schoolId: inserted.schoolId,
              name: inserted.name,
              language: inserted.language,
              privacy: inserted.privacy,
              actor: { userId: actor.id, role: actor.role, schoolId: actor.schoolId },
            },
            auditContext,
          ),
          tx,
        );
        return inserted;
      });
    } catch (error) {
      throw this.spaceNameConflictOr(error, dto.name);
    }

    return SpaceMapper.toEntity(created);
  }

  /**
   * PATCH /documents/spaces/:id (§4.1, #97): edits the name, description, main language and privacy.
   * The school of a space never changes. 404 for an unknown space, 403 outside the schools where the
   * caller holds `spaces:update` (or `documents:manage`), 400 for an empty body or deactivated school,
   * 409 on a name already used in the school. Records `space_updated` inside the transaction with the
   * changed fields; a request that changes nothing writes nothing and records nothing.
   */
  async updateSpace(
    id: string,
    dto: UpdateSpaceDto,
    actor: AuthenticatedUser,
    auditContext: AuditRequestContext = SYSTEM_AUDIT_CONTEXT,
  ): Promise<SpaceEntity> {
    const next = {
      name: dto.name,
      // null and '' both clear the description.
      description: dto.description === undefined ? undefined : dto.description || null,
      language: dto.language,
      privacy: dto.privacy,
    };

    try {
      return await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM spaces WHERE id = ${id} FOR UPDATE`;
        const space = await tx.space.findFirst({
          where: { id, ...ACTIVE_SPACE },
          include: { school: { select: { status: true } } },
        });
        if (!space) {
          throw new NotFoundException(`Space with ID ${id} not found`);
        }
        assertSchoolAccess(actor, 'spaces:update', space.schoolId);
        if (space.school?.status?.toLowerCase() === 'deactivated') {
          throw new BadRequestException('Cannot update a space of a deactivated school');
        }

        if (Object.values(next).every((value) => value === undefined)) {
          throw new BadRequestException('Provide at least one field to update: name, description, language or privacy');
        }

        const changes: Record<string, { from: unknown; to: unknown }> = {};
        for (const field of ['name', 'description', 'language', 'privacy'] as const) {
          if (next[field] !== undefined && next[field] !== space[field]) {
            changes[field] = { from: space[field], to: next[field] };
          }
        }
        if (Object.keys(changes).length === 0) {
          return SpaceMapper.toEntity(space);
        }

        if (changes.name) {
          await this.assertSpaceNameIsFree(space.schoolId, changes.name.to as string, id, tx);
        }

        const updated = await tx.space.update({
          where: { id },
          data: Object.fromEntries(Object.entries(changes).map(([field, change]) => [field, change.to])),
        });

        await this.audit.record(
          AuditEvents.spaceUpdated(
            {
              spaceId: id,
              schoolId: space.schoolId,
              actor: { userId: actor.id, role: actor.role, schoolId: actor.schoolId },
              changes,
            },
            auditContext,
          ),
          tx,
        );
        return SpaceMapper.toEntity(updated);
      });
    } catch (error) {
      throw this.spaceNameConflictOr(error, dto.name ?? id);
    }
  }

  /**
   * DELETE /documents/spaces/:id (§4.1, #98): soft delete. 404 for an unknown or already deleted space, 403
   * outside the schools where the caller holds `spaces:delete` (or `documents:manage`). One write sets
   * `deleted_at` and renames the row (`<name> [deleted <date>]`) so the name can be reused in the school
   * despite the unique index (school_id, name). The documents are not modified: they are hidden through the
   * space (ACTIVE_DOCUMENT). Records `space_deleted` with the original name.
   */
  async deleteSpace(
    id: string,
    actor: AuthenticatedUser,
    auditContext: AuditRequestContext = SYSTEM_AUDIT_CONTEXT,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM spaces WHERE id = ${id} FOR UPDATE`;
      const space = await tx.space.findFirst({
        where: { id, ...ACTIVE_SPACE },
        include: { school: { select: { status: true } } },
      });
      if (!space) {
        throw new NotFoundException(`Space with ID ${id} not found`);
      }
      assertSchoolAccess(actor, 'spaces:delete', space.schoolId);
      if (space.school?.status?.toLowerCase() === 'deactivated') {
        throw new BadRequestException('Cannot delete a space of a deactivated school');
      }

      const documentsCount = await tx.document.count({ where: { spaceId: id, deletedAt: null } });

      const deletedAt = new Date();
      const suffix = ` [deleted ${deletedAt.toISOString()}]`;
      // Array.from keeps multi-byte characters whole when an old, long name has to be shortened.
      const name = Array.from(space.name).slice(0, SPACE_NAME_COLUMN_LENGTH - suffix.length).join('') + suffix;

      // Conditional on deleted_at: of two simultaneous deletes, only one goes through.
      const { count } = await tx.space.updateMany({
        where: { id, ...ACTIVE_SPACE },
        data: { deletedAt, name, updatedAt: deletedAt },
      });
      if (count === 0) {
        throw new NotFoundException(`Space with ID ${id} not found`);
      }

      if (this.outbox) {
        await this.outbox.recordSpaceDeletedEvents(tx, {
          spaceId: id,
          schoolId: space.schoolId,
          languageHint: space.language ?? null,
        });
      }

      await this.audit.record(
        AuditEvents.spaceDeleted(
          {
            spaceId: id,
            schoolId: space.schoolId,
            name: space.name,
            documentsCount,
            actor: { userId: actor.id, role: actor.role, schoolId: actor.schoolId },
          },
          auditContext,
        ),
        tx,
      );
    });

    void this.outboxDispatcher?.notifyPendingEvents();
  }

  /** Clear 409 in the normal case; the unique index (school_id, name) still decides under concurrency. */
  private async assertSpaceNameIsFree(
    schoolId: string,
    name: string,
    exceptSpaceId?: string,
    tx: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<void> {
    const taken = await tx.space.findFirst({
      where: { ...ACTIVE_SPACE, schoolId, name, ...(exceptSpaceId ? { id: { not: exceptSpaceId } } : {}) },
      select: { id: true },
    });
    if (taken) {
      throw new ConflictException(spaceNameTakenMessage(name));
    }
  }

  /** Maps the unique-index violation (two simultaneous requests) to the same 409; returns other errors as is. */
  private spaceNameConflictOr(error: unknown, name: string): unknown {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      return new ConflictException(spaceNameTakenMessage(name));
    }
    return error;
  }

  /**
   * Get a single space by ID (§4.5, §4.7, #89, #99). Same visibility rule as the list: a space the caller may not
   * see answers 404, exactly like an unknown or deleted one, so its existence is not revealed.
   */
  async findSpaceById(id: string, actor: AuthenticatedUser): Promise<SpaceEntity> {
    const visible = this.visibleSpacesWhere(actor);
    const space = await this.prisma.space.findFirst({ where: { AND: [{ id }, visible] } });
    if (!space) {
      throw new NotFoundException(`Space with ID ${id} not found`);
    }
    return SpaceMapper.toEntity(space);
  }

  /**
   * Validates an uploaded file prior to storage and ingestion (§5.2 Ingestion, #100).
   * Verifies school access to the space, checks MIME magic bytes, size limit,
   * runs malware scanning, and checks for duplicates within the target space.
   */
  async validateUploadedFile(
    spaceId: string,
    file: UploadedFile,
    actor: AuthenticatedUser,
  ): Promise<ValidatedFileEntity> {
    const space = await this.prisma.space.findFirst({
      where: { id: spaceId, ...ACTIVE_SPACE },
      select: { schoolId: true },
    });
    if (!space) {
      throw new NotFoundException(`Space with ID ${spaceId} not found`);
    }
    assertSchoolAccess(actor, 'documents:manage', space.schoolId);

    if (!file || !file.buffer) {
      throw new BadRequestException('A file must be uploaded under the "file" field');
    }

    const validated = await this.fileValidationService.validateFile({
      buffer: file.buffer,
      originalName: file.originalname,
      declaredMimeType: file.mimetype,
      spaceId,
    });

    return new ValidatedFileEntity({
      valid: true,
      checksum: validated.checksum,
      mimeType: validated.mimeType,
      extension: validated.extension,
      size: validated.size,
    });
  }

  /**
   * Uploads a document (PDF, Office OpenXML/OLE2, OpenDocument, Text/Markdown/CSV) to a space (§4.1, §6 Scalabilité, §9, #102, #150):
   * 1. Validates space exists and verifies caller has `documents:manage` access to space's school.
   * 2. Runs pre-ingestion validation (size, magic bytes & deep container inspection, antivirus, duplicates).
   * 3. Confirms verified MIME type is an allowed document format (directing images to `/upload-image`).
   * 4. Atomically writes file to storage via `StorageService`.
   * 5. Atomically creates Document, DocumentVersion (v1, status: 'pending'), and format-specific ProcessingJob in DB.
   * 6. Enqueues background job to `ProcessingQueueService` asynchronously with the format-aware pipeline step.
   * 7. Returns `DocumentEntity` with `currentVersion`.
   */
  async uploadPdf(
    spaceId: string,
    file: UploadedFile,
    dto: UploadDocumentDto,
    actor: AuthenticatedUser,
    auditContext?: AuditRequestContext,
  ): Promise<DocumentEntity> {
    const space = await this.prisma.space.findFirst({
      where: { id: spaceId, ...ACTIVE_SPACE },
      select: { id: true, schoolId: true, language: true },
    });
    if (!space) {
      throw new NotFoundException(`Space with ID ${spaceId} not found`);
    }

    assertSchoolAccess(actor, 'documents:manage', space.schoolId);

    if (!file || !file.buffer || file.buffer.length === 0) {
      throw new BadRequestException('A PDF file must be uploaded under the "file" field');
    }

    // Run pre-ingestion validation (size, magic bytes, antivirus, duplicates)
    const validated = await this.fileValidationService.validateFile({
      buffer: file.buffer,
      originalName: file.originalname,
      declaredMimeType: file.mimetype,
      spaceId,
    });

    if (isImageMimeType(validated.mimeType)) {
      throw new BadRequestException(
        'Images should be uploaded via the dedicated image upload endpoint (POST /documents/spaces/:spaceId/upload-image) for OCR processing.',
      );
    }

    const { title, author, tags } = this.resolveUploadMetadata(file, dto, actor, 'Untitled Document');

    const documentId = randomUUID();
    const versionId = randomUUID();
    const jobId = randomUUID();
    const versionNo = 1;
    const storageKey = buildDocumentStorageKey({
      spaceId,
      documentId,
      version: versionNo,
      extension: validated.extension,
    });

    // 1. Save file to storage
    await this.storageService.save(storageKey, file.buffer);

    // 2. Determine initial processing step based on document format (§4.1, §9, #150)
    const step = determineInitialProcessingStep(validated.mimeType);

    // 3. Perform DB transaction
    try {
      const { createdDoc, createdVersion } = await this.prisma.$transaction(async (tx) => {
        const lockedSpace = await tx.$queryRaw<Array<{ id: string; deletedAt: Date | null; language?: string }>>`
          SELECT id, deleted_at AS deletedAt, language FROM spaces WHERE id = ${spaceId} FOR UPDATE
        `;
        if (lockedSpace.length === 0 || lockedSpace[0].deletedAt !== null) {
          throw new NotFoundException(`Space with ID ${spaceId} not found`);
        }

        const doc = await tx.document.create({
          data: {
            id: documentId,
            spaceId,
            title,
            author,
            tags,
          },
        });

        const ver = await tx.documentVersion.create({
          data: {
            id: versionId,
            documentId,
            versionNo,
            storageKey,
            mimeType: validated.mimeType,
            checksum: validated.checksum,
            status: 'pending',
            pageCount: 0,
          },
        });

        await tx.processingJob.create({
          data: {
            id: jobId,
            versionId,
            step,
            status: 'pending',
            durationMs: 0,
            ocrConfidence: 1.0,
            pageCount: 0,
            chunkCount: 0,
          },
        });

        // #111: the first version is the current one.
        await tx.document.update({ where: { id: documentId }, data: { currentVersionId: versionId } });

        if (this.outbox) {
          await this.outbox.recordLifecycleEvent(tx, {
            eventType: 'version.uploaded',
            schoolId: space.schoolId,
            spaceId,
            documentId,
            versionId,
            versionNo,
            storageKey,
            mimeType: validated.mimeType,
            checksum: validated.checksum,
            languageHint: lockedSpace[0].language ?? space.language ?? null,
            accessRules: [],
          });
        }

        return { createdDoc: { ...doc, currentVersionId: versionId }, createdVersion: ver };
      });

      // 4. Dispatch background processing job
      this.processingQueueService.enqueueJob({
        jobId,
        versionId,
        documentId,
        spaceId,
        storageKey,
        mimeType: validated.mimeType,
        targetStep: step,
      });

      // 5. Record tamper-evident audit event (§4.5, #107)
      await this.audit.record(
        AuditEvents.documentUploaded(
          {
            documentId,
            spaceId,
            schoolId: space.schoolId,
            versionNo,
            versionId,
            checksum: validated.checksum,
            mimeType: validated.mimeType,
            actor: { userId: actor.id, role: actor.role, schoolId: actor.schoolId },
          },
          auditContext ?? SYSTEM_AUDIT_CONTEXT,
        ),
      );

      void this.outboxDispatcher?.notifyPendingEvents();

      return DocumentMapper.toEntity(createdDoc, createdVersion);
    } catch (err) {
      // Clean up written file from storage if DB transaction failed
      await this.storageService.delete(storageKey).catch(() => {});
      throw err;
    }
  }

  /**
   * Uploads an image (JPEG, PNG, HEIC) to a space (§4.1, §9, #103):
   * 1. Validates space exists and verifies caller has `documents:create` access to space's school.
   * 2. Runs pre-ingestion validation (size, magic bytes, antivirus, duplicates).
   * 3. Confirms verified MIME type is an allowed image format (`image/jpeg`, `image/png`, `image/heic`, `image/heif`).
   * 4. Converts HEIC to JPEG if needed via `ImageConversionService` so downstream OCR can decode it directly.
   * 5. Atomically writes file to storage via `StorageService`.
   * 6. Atomically creates Document, DocumentVersion (v1, status: 'pending', pageCount: 1), and ProcessingJob (step: 'ocr', status: 'pending') in DB.
   * 7. Enqueues background job to `ProcessingQueueService` for OCR asynchronously.
   * 8. Returns `DocumentEntity` with `currentVersion`.
   */
  async uploadImage(
    spaceId: string,
    file: UploadedFile,
    dto: UploadDocumentDto,
    actor: AuthenticatedUser,
    auditContext?: AuditRequestContext,
  ): Promise<DocumentEntity> {
    const space = await this.prisma.space.findFirst({
      where: { id: spaceId, ...ACTIVE_SPACE },
      select: { id: true, schoolId: true, language: true },
    });
    if (!space) {
      throw new NotFoundException(`Space with ID ${spaceId} not found`);
    }

    assertSchoolAccess(actor, 'documents:manage', space.schoolId);

    if (!file || !file.buffer || file.buffer.length === 0) {
      throw new BadRequestException('An image file must be uploaded under the "file" field');
    }

    // Run pre-ingestion validation (size, magic bytes, antivirus, duplicates)
    const validated = await this.fileValidationService.validateFile({
      buffer: file.buffer,
      originalName: file.originalname,
      declaredMimeType: file.mimetype,
      spaceId,
    });

    if (!isImageMimeType(validated.mimeType)) {
      throw new BadRequestException(
        `Only JPEG, PNG, and HEIC images are supported by this endpoint (detected: ${validated.mimeType}). For PDF and office documents, use the document upload endpoint.`,
      );
    }

    // Convert HEIC to JPEG if necessary for OCR processing
    const prepared = await this.imageConversionService.prepareImageForOcr(
      file.buffer,
      validated.mimeType,
    );

    const { title, author, tags } = this.resolveUploadMetadata(file, dto, actor, 'Untitled Image');

    const documentId = randomUUID();
    const versionId = randomUUID();
    const jobId = randomUUID();
    const versionNo = 1;
    const storageKey = buildDocumentStorageKey({
      spaceId,
      documentId,
      version: versionNo,
      extension: prepared.extension,
    });

    // 1. Save file to storage
    await this.storageService.save(storageKey, prepared.buffer);

    // 2. Perform DB transaction
    try {
      const { createdDoc, createdVersion } = await this.prisma.$transaction(async (tx) => {
        const lockedSpace = await tx.$queryRaw<Array<{ id: string; deletedAt: Date | null }>>`
          SELECT id, deleted_at AS deletedAt FROM spaces WHERE id = ${spaceId} FOR UPDATE
        `;
        if (lockedSpace.length === 0 || lockedSpace[0].deletedAt !== null) {
          throw new NotFoundException(`Space with ID ${spaceId} not found`);
        }

        const doc = await tx.document.create({
          data: {
            id: documentId,
            spaceId,
            title,
            author,
            tags,
          },
        });

        const ver = await tx.documentVersion.create({
          data: {
            id: versionId,
            documentId,
            versionNo,
            storageKey,
            mimeType: prepared.mimeType,
            checksum: validated.checksum,
            status: 'pending',
            pageCount: 1, // Single-page image
          },
        });

        await tx.processingJob.create({
          data: {
            id: jobId,
            versionId,
            step: 'ocr',
            status: 'pending',
            durationMs: 0,
            ocrConfidence: 1.0,
            pageCount: 1,
            chunkCount: 0,
          },
        });

        // #111: the first version is the current one.
        await tx.document.update({ where: { id: documentId }, data: { currentVersionId: versionId } });

        if (this.outbox) {
          await this.outbox.recordLifecycleEvent(tx, {
            eventType: 'version.uploaded',
            schoolId: space.schoolId,
            spaceId,
            documentId,
            versionId,
            versionNo,
            storageKey,
            mimeType: prepared.mimeType,
            checksum: validated.checksum,
            languageHint: space.language ?? null,
            accessRules: [],
          });
        }

        return { createdDoc: { ...doc, currentVersionId: versionId }, createdVersion: ver };
      });

      // 3. Dispatch background processing job targeting OCR
      this.processingQueueService.enqueueJob({
        jobId,
        versionId,
        documentId,
        spaceId,
        storageKey,
        mimeType: prepared.mimeType,
        targetStep: 'ocr',
      });

      // 4. Record tamper-evident audit event (§4.5, #107)
      await this.audit.record(
        AuditEvents.documentUploaded(
          {
            documentId,
            spaceId,
            schoolId: space.schoolId,
            versionNo,
            versionId,
            checksum: validated.checksum,
            mimeType: prepared.mimeType,
            actor: { userId: actor.id, role: actor.role, schoolId: actor.schoolId },
          },
          auditContext ?? SYSTEM_AUDIT_CONTEXT,
        ),
      );

      void this.outboxDispatcher?.notifyPendingEvents();

      return DocumentMapper.toEntity(createdDoc, createdVersion);
    } catch (err) {
      // Clean up written file from storage if DB transaction failed
      await this.storageService.delete(storageKey).catch(() => {});
      throw err;
    }
  }

  private resolveUploadMetadata(
    file: UploadedFile,
    dto: UploadDocumentDto | undefined,
    actor: AuthenticatedUser,
    fallbackTitle: string,
  ): { title: string; author: string; tags: string } {
    const rawTitle = dto?.title?.trim() ?? '';
    const rawAuthor = dto?.author?.trim() ?? '';
    if (rawTitle.length > DOCUMENT_FIELD_COLUMN_LENGTH) {
      throw new BadRequestException(
        `title must be shorter than or equal to ${DOCUMENT_FIELD_COLUMN_LENGTH} characters`,
      );
    }
    if (rawAuthor.length > DOCUMENT_FIELD_COLUMN_LENGTH) {
      throw new BadRequestException(
        `author must be shorter than or equal to ${DOCUMENT_FIELD_COLUMN_LENGTH} characters`,
      );
    }
    const parsedTags = parseTags(dto?.tags);
    if (parsedTags.length > DOCUMENT_MAX_TAGS) {
      throw new BadRequestException(`tags must contain at most ${DOCUMENT_MAX_TAGS} tags`);
    }
    const tags = parsedTags.join(',');
    if (tags.length > DOCUMENT_FIELD_COLUMN_LENGTH) {
      throw new BadRequestException(
        `tags must be shorter than or equal to ${DOCUMENT_FIELD_COLUMN_LENGTH} characters`,
      );
    }

    const defaultTitle = (
      file.originalname ? file.originalname.replace(/\.[^/.]+$/, '').trim() : ''
    ).slice(0, DOCUMENT_FIELD_COLUMN_LENGTH);
    const title = rawTitle || defaultTitle || fallbackTitle;
    const author = (rawAuthor || actor.fullName || '').slice(0, DOCUMENT_FIELD_COLUMN_LENGTH);
    return { title, author, tags };
  }

  /**
   * Asserts whether the caller is authorized to download or stream a document version (§4.3, §7, #104).
   *
   * Authorization matrix:
   * 1. Platform admin (web): can download any version of any document across the platform.
   * 2. School admin / Document manager (web + mobile): can download any version of documents
   *    in the school(s) where they hold `documents:manage` rights, published or not.
   * 3. Staff / Student / Parent / Guest:
   *    a) Can download ANY version cited in an answer generated for them (conversation references).
   *    b) Can download the CURRENT version if the document is published to them (#109: a school, role,
   *       class, group or user rule matches them). A document without rules is visible to managers only.
   *    c) Cannot download un-cited past versions (returns 403).
   *    d) Cannot download documents out of their school/group scope (returns 403).
   */
  async assertCanDownloadDocumentVersion(
    actor: AuthenticatedUser,
    document: {
      id: string;
      spaceId: string;
      space: { schoolId: string };
    },
    version: {
      id: string;
      versionNo: number;
      status: DocumentVersionStatus;
    },
  ): Promise<void> {
    // 1. Platform admin: global access
    if (actor.isPlatformAdmin || actor.assignments.some((a) => a.scope === 'platform')) {
      return;
    }

    // 2. Document managers of this school
    if (canInSchool(actor, 'documents:manage', document.space.schoolId)) {
      return;
    }

    // 3. User must at least belong to the school of this space
    if (!actor.schoolIds.includes(document.space.schoolId)) {
      throw new ForbiddenException('You do not have access to documents in this school');
    }

    // 4. Availability and publication rules (#109, #112, #127): readers may only download available versions of
    //    documents still visible to them, even if an earlier answer cited that version.
    if (version.status !== AVAILABLE_STATUS || !(await isDocumentVisibleTo(this.prisma, actor, document.id))) {
      throw new ForbiddenException(NOT_PUBLISHED_TO_YOU);
    }

    // 5. Citation check: if this specific available version is cited in an answer generated for this user
    const citation = await this.prisma.messageReference.findFirst({
      where: {
        documentVersionId: version.id,
        message: {
          deletedAt: null,
          conversation: {
            userId: actor.id,
            deletedAt: null,
          },
        },
      },
      select: { id: true },
    });

    if (citation) {
      return;
    }

    // 6. If not cited in user's own answers, only the CURRENT version can be downloaded: for a reader, the
    //    latest available one (#112), never a version still in processing.
    const latestVersion = await this.prisma.documentVersion.findFirst({
      where: { documentId: document.id, status: AVAILABLE_STATUS },
      orderBy: { versionNo: 'desc' },
      select: { id: true },
    });

    if (latestVersion?.id !== version.id) {
      throw new ForbiddenException(
        'Historical document versions can only be accessed by document managers or when cited in your conversations',
      );
    }
  }

  /**
   * Streams a document version with HTTP range request support (§4.3, §7, #104).
   *
   * @param options.documentId Document UUID
   * @param options.versionRef Version number (integer string), version UUID, or 'latest'
   * @param options.actor Authenticated user requesting the file
   * @param options.rangeHeader Optional HTTP `Range` header (e.g. `bytes=0-1023`)
   * @param options.disposition 'attachment' for download prompt or 'inline' for viewer streaming
   */
  async getDocumentVersionStream(options: {
    documentId: string;
    versionRef?: string;
    actor: AuthenticatedUser;
    rangeHeader?: string;
    disposition?: 'attachment' | 'inline';
  }): Promise<{
    stream: Readable;
    statusCode: number;
    headers: Record<string, string | number>;
    filename: string;
    mimeType: string;
  }> {
    const { documentId, versionRef, actor, rangeHeader, disposition = 'attachment' } = options;

    const document = await this.prisma.document.findFirst({
      where: { id: documentId, ...ACTIVE_DOCUMENT },
      include: {
        space: { select: { id: true, schoolId: true, privacy: true } },
      },
    });

    if (!document) {
      throw new NotFoundException(`Document with ID ${documentId} not found`);
    }

    // Resolve target version
    let version;
    if (!versionRef || versionRef === 'latest') {
      // Managers get the newest version; readers the newest available one (#112).
      const reader = !canInSchool(actor, 'documents:manage', document.space.schoolId);
      version = await this.prisma.documentVersion.findFirst({
        where: { documentId, ...(reader ? { status: 'available' as const } : {}) },
        orderBy: { versionNo: 'desc' },
      });
      // Nothing processed yet: for a reader the document is not there yet, like in the list (403, as details).
      if (!version && reader) throw new ForbiddenException(NOT_PUBLISHED_TO_YOU);
    } else if (/^\d+$/.test(versionRef.trim())) {
      const versionNo = parseInt(versionRef.trim(), 10);
      version = await this.prisma.documentVersion.findFirst({
        where: { documentId, versionNo },
      });
    } else {
      version = await this.prisma.documentVersion.findFirst({
        where: { documentId, id: versionRef.trim() },
      });
    }

    if (!version) {
      throw new NotFoundException(
        `Version ${versionRef ?? 'latest'} not found for document with ID ${documentId}`,
      );
    }

    // Enforce role-based access control
    await this.assertCanDownloadDocumentVersion(actor, document, version);

    // Retrieve storage file metadata
    const metadata = await this.storageService.getMetadata(version.storageKey);
    const totalSize = metadata.size;

    // Parse byte range (RFC 7233)
    const range = parseHttpRange(rangeHeader, totalSize);

    // Open read stream for requested byte segment
    const stream = await this.storageService.read(version.storageKey, {
      start: range.start,
      end: range.end,
    });

    const ext = path.extname(version.storageKey) || '';
    const cleanTitle = document.title.trim() || 'document';
    const filename = cleanTitle.toLowerCase().endsWith(ext.toLowerCase())
      ? cleanTitle
      : `${cleanTitle}${ext}`;

    const { ascii, utf8 } = formatContentDispositionFilename(filename);

    const headers: Record<string, string | number> = {
      'Content-Type': version.mimeType,
      'Content-Length': range.chunkSize,
      'Accept-Ranges': 'bytes',
      'Content-Disposition': `${disposition}; filename="${ascii}"; filename*=UTF-8''${utf8}`,
      'ETag': `"${version.checksum}"`,
      'Last-Modified': version.updatedAt.toUTCString(),
      // Revalidate on every use: access can be withdrawn at any time (#110), so no copy may be reused unchecked.
      'Cache-Control': 'private, no-cache',
    };

    if (range.isRange && range.contentRange) {
      headers['Content-Range'] = range.contentRange;
    }

    return {
      stream,
      statusCode: range.statusCode,
      headers,
      filename,
      mimeType: version.mimeType,
    };
  }

  /**
   * Lists the version history of a document (§4.5, #107):
   * 1. Verifies document exists and caller has `documents:update` rights in the space school.
   *    (Platform admins, school admins, and staff with document rights; mobile users cannot call this).
   * 2. Returns versions ordered newest first (`versionNo: 'desc'`).
   * 3. Enriches each version with size (from storage metadata) and uploader details (from audit trail).
   */
  async listDocumentVersions(
    documentId: string,
    actor: AuthenticatedUser,
  ): Promise<DocumentVersionItemEntity[]> {
    const doc = await this.findDocumentInScope(documentId, actor, 'documents:manage');

    const versions = await this.prisma.documentVersion.findMany({
      where: { documentId: doc.id },
      orderBy: { versionNo: 'desc' },
    });

    if (versions.length === 0) {
      return [];
    }

    const latestVersionNo = versions[0].versionNo;

    // Resolve file sizes from storage in parallel
    const sizes = await Promise.all(
      versions.map(async (v) => {
        try {
          const meta = await this.storageService.getMetadata(v.storageKey);
          return meta.size ?? 0;
        } catch {
          return 0;
        }
      }),
    );

    // Look up uploaders from the append-only audit trail
    const auditEvents = await this.prisma.auditEvent.findMany({
      where: {
        entityType: 'document',
        entityId: doc.id,
        action: {
          in: [
            AuditAction.DOCUMENT_UPLOADED,
            AuditAction.DOCUMENT_REPLACED,
            'document_uploaded',
            'document_replaced',
            'document_created',
          ],
        },
      },
      select: {
        actorId: true,
        details: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'desc' },
    });

    const versionUploaderMap = new Map<string, string>();
    for (const event of auditEvents) {
      if (!event.actorId) continue;
      const details = event.details as Record<string, unknown> | null;
      if (details) {
        if (typeof details.versionId === 'string' && !versionUploaderMap.has(details.versionId)) {
          versionUploaderMap.set(details.versionId, event.actorId);
        }
        if (typeof details.versionNo === 'number') {
          const key = `no_${details.versionNo}`;
          if (!versionUploaderMap.has(key)) {
            versionUploaderMap.set(key, event.actorId);
          }
        }
      }
    }

    const actorIds = Array.from(new Set(Array.from(versionUploaderMap.values())));
    const userMap = new Map<string, DocumentVersionUploaderEntity>();

    if (actorIds.length > 0) {
      const users = await this.prisma.user.findMany({
        where: { id: { in: actorIds } },
        select: { id: true, fullName: true, email: true },
      });
      for (const u of users) {
        userMap.set(
          u.id,
          new DocumentVersionUploaderEntity({
            id: u.id,
            name: u.fullName,
            email: u.email,
          }),
        );
      }
    }

    return versions.map((v, index) => {
      const actorId =
        versionUploaderMap.get(v.id) ?? versionUploaderMap.get(`no_${v.versionNo}`);
      const uploader = actorId
        ? (userMap.get(actorId) ??
          new DocumentVersionUploaderEntity({
            id: actorId,
            name: 'System User',
            email: '',
          }))
        : null;

      return new DocumentVersionItemEntity({
        id: v.id,
        documentId: v.documentId,
        versionNumber: v.versionNo,
        versionNo: v.versionNo,
        date: v.createdAt,
        createdAt: v.createdAt,
        uploader,
        size: sizes[index],
        checksum: v.checksum,
        status: v.status,
        statusError: v.statusError ?? null,
        mimeType: v.mimeType,
        storageKey: v.storageKey,
        pageCount: v.pageCount,
        isCurrent: v.versionNo === latestVersionNo,
      });
    });
  }
}
