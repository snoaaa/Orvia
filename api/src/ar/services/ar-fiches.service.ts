import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { AuditAction, AuditCategory } from '../../audit/constants/audit-events.constants.js';
import { AuditService } from '../../audit/services/audit.service.js';
import {
  SYSTEM_AUDIT_CONTEXT,
  type AuditRequestContext,
} from '../../audit/utils/audit-request-context.util.js';
import type { AuthenticatedUser } from '../../auth/types/authenticated-user.js';
import { schoolIdFilter } from '../../auth/utils/school-scope.util.js';
import { PrismaService } from '../../database/prisma.service.js';
import type { UploadedFile } from '../../documents/interfaces/index.js';
import { AntivirusService } from '../../documents/services/antivirus.service.js';
import { ImageConversionService } from '../../documents/services/image-conversion.service.js';
import { ACTIVE_SPACE } from '../../documents/utils/active-space.util.js';
import { SearchService } from '../../search/services/search.service.js';
import type { SearchQueryDto } from '../../search/dto/search-query.dto.js';
import { STORAGE_SERVICE } from '../../storage/storage.constants.js';
import type { StorageService } from '../../storage/storage.service.js';
import { openAvatarStream, type AvatarStreamPayload } from '../../storage/utils/avatar-stream.util.js';
import { AR_EVIDENCE_PASSAGES_MAX, AR_FICHE_STATUSES } from '../constants/ar.constants.js';
import type {
  ArSearchDto,
  ArStepDto,
  CreateArFicheDto,
  ListArFichesQueryDto,
  ListAssistFichesQueryDto,
  UpdateArFicheDto,
} from '../dto/ar.dto.js';
import {
  ArEvidenceEntity,
  ArFicheEntity,
  ArFicheSummaryEntity,
  ArPassageEntity,
  ArStepEntity,
  PaginatedArFichesEntity,
} from '../entities/ar.entities.js';
import {
  AR_FICHE_INCLUDE,
  type ArFicheRow,
  assertCanManageAr,
  visiblePublishedArFicheWhere,
} from '../utils/ar-access.util.js';
import { prepareArImage } from '../utils/ar-image.util.js';
import {
  buildMarkerUri,
  generateMarkerCode,
  normalizeMarkerCode,
  sanitizeMarkerOverlay,
  type ArMarkerOverlay,
} from '../utils/ar.utils.js';

interface SanitizedStep {
  title: string;
  instruction: string;
  warning: string | null;
  marker: ArMarkerOverlay | null;
  evidenceQuery: string | null;
  evidenceDocumentId: string | null;
  evidenceVersionId: string | null;
  evidencePageOrImageId: string | null;
}

interface EvidencePreferences {
  documentId?: string | null;
  versionId?: string | null;
  pageOrImageId?: string | null;
}

type FicheImageBase = 'admin' | 'assist';

/**
 * AR fiches and steps (spec §8.1): management for the portal (`ar:manage`, scoped to the schools of the
 * spaces) and the mobile AR side (`ar:use`, published fiches of the spaces the user may read). Evidence is
 * retrieved with the corpus search (hybrid RAG search), so the same document access rules apply (§4.7).
 */
@Injectable()
export class ArFichesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly searchService: SearchService,
    private readonly antivirus: AntivirusService,
    private readonly imageConversion: ImageConversionService,
    private readonly audit: AuditService,
    @Inject(STORAGE_SERVICE) private readonly storage: StorageService,
  ) {}

  // ---------------------------------------------------------------------------------------------
  // Portal management (ar:manage)
  // ---------------------------------------------------------------------------------------------

  async listAdmin(actor: AuthenticatedUser, query: ListArFichesQueryDto): Promise<PaginatedArFichesEntity> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const allowed = schoolIdFilter(actor, 'ar:manage');
    if (query.schoolId && allowed && !allowed.in.includes(query.schoolId)) {
      throw new ForbiddenException('You do not have access to this school');
    }
    const spaceWhere: Prisma.SpaceWhereInput = { ...ACTIVE_SPACE };
    if (query.schoolId) spaceWhere.schoolId = query.schoolId;
    else if (allowed) spaceWhere.schoolId = { in: allowed.in };

    const where: Prisma.ArFicheWhereInput = {
      deletedAt: null,
      ...(query.status ? { status: query.status } : {}),
      ...(query.spaceId ? { spaceId: query.spaceId } : {}),
      space: spaceWhere,
      ...(query.q
        ? { OR: [{ title: { contains: query.q } }, { description: { contains: query.q } }] }
        : {}),
    };
    const [total, rows] = await Promise.all([
      this.prisma.arFiche.count({ where }),
      this.prisma.arFiche.findMany({
        where,
        include: AR_FICHE_INCLUDE,
        orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);
    return new PaginatedArFichesEntity({
      data: rows.map((row) => this.toSummary(row, 'admin')),
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    });
  }

  async getAdmin(actor: AuthenticatedUser, id: string): Promise<ArFicheEntity> {
    return this.toEntity(await this.findManageable(actor, id), 'admin');
  }

  async createAdmin(
    actor: AuthenticatedUser,
    dto: CreateArFicheDto,
    auditContext: AuditRequestContext = SYSTEM_AUDIT_CONTEXT,
  ): Promise<ArFicheEntity> {
    const space = await this.prisma.space.findFirst({
      where: { id: dto.spaceId, deletedAt: null },
      select: { id: true, schoolId: true },
    });
    if (!space) throw new NotFoundException('Space not found');
    assertCanManageAr(actor, space.schoolId);

    const steps = this.sanitizeSteps(dto.steps);
    await this.validateEvidenceReferences(space.id, steps);
    const status = dto.status ?? 'draft';
    const markerCode = await this.generateUniqueMarkerCode();

    const created = await this.prisma.$transaction(async (tx) => {
      const fiche = await tx.arFiche.create({
        data: {
          spaceId: space.id,
          title: dto.title,
          description: dto.description ?? '',
          status,
          markerCode,
          createdById: actor.id,
          steps: { create: steps.map((step, index) => this.toStepData(step, index)) },
        },
        select: { id: true },
      });
      await this.recordAudit(
        actor,
        space.schoolId,
        AuditAction.AR_FICHE_CREATED,
        fiche.id,
        { title: dto.title, spaceId: space.id, status, stepCount: steps.length },
        auditContext,
        tx,
      );
      return fiche;
    });
    return this.getAdmin(actor, created.id);
  }

  async updateAdmin(
    actor: AuthenticatedUser,
    id: string,
    dto: UpdateArFicheDto,
    auditContext: AuditRequestContext = SYSTEM_AUDIT_CONTEXT,
  ): Promise<ArFicheEntity> {
    const fiche = await this.findManageable(actor, id);
    const targetSpaceId = dto.spaceId ?? fiche.spaceId;
    let targetSchoolId = fiche.space.schoolId;
    if (dto.spaceId && dto.spaceId !== fiche.spaceId) {
      const space = await this.prisma.space.findFirst({
        where: { id: dto.spaceId, deletedAt: null },
        select: { id: true, schoolId: true },
      });
      if (!space) throw new NotFoundException('Space not found');
      assertCanManageAr(actor, space.schoolId);
      targetSchoolId = space.schoolId;
    }

    let steps: SanitizedStep[] | null = null;
    if (dto.steps !== undefined) {
      steps = this.sanitizeSteps(dto.steps);
      await this.validateEvidenceReferences(targetSpaceId, steps);
    } else if (dto.spaceId && dto.spaceId !== fiche.spaceId) {
      const existing = fiche.steps.map((step) => this.rowToSanitizedStep(step));
      await this.validateEvidenceReferences(targetSpaceId, existing);
    }

    const nextStatus = dto.status ?? fiche.status;
    await this.prisma.$transaction(async (tx) => {
      await tx.arFiche.update({
        where: { id: fiche.id },
        data: {
          ...(dto.title !== undefined ? { title: dto.title } : {}),
          ...(dto.description !== undefined ? { description: dto.description } : {}),
          ...(dto.spaceId !== undefined ? { spaceId: dto.spaceId } : {}),
          ...(dto.status !== undefined ? { status: dto.status } : {}),
        },
      });
      if (steps !== null) {
        await tx.arStep.deleteMany({ where: { ficheId: fiche.id } });
        if (steps.length > 0) {
          await tx.arStep.createMany({
            data: steps.map((step, index) => ({
              ...this.toStepData(step, index),
              ficheId: fiche.id,
            })),
          });
        }
      }
      const publishedNow = nextStatus === 'published' && fiche.status !== 'published';
      await this.recordAudit(
        actor,
        targetSchoolId,
        publishedNow ? AuditAction.AR_FICHE_PUBLISHED : AuditAction.AR_FICHE_UPDATED,
        fiche.id,
        {
          title: dto.title ?? fiche.title,
          spaceId: targetSpaceId,
          status: nextStatus,
          steps: steps === null ? fiche.steps.length : steps.length,
        },
        auditContext,
        tx,
      );
    });
    return this.getAdmin(actor, fiche.id);
  }

  async deleteAdmin(
    actor: AuthenticatedUser,
    id: string,
    auditContext: AuditRequestContext = SYSTEM_AUDIT_CONTEXT,
  ): Promise<void> {
    const fiche = await this.findManageable(actor, id);
    await this.prisma.$transaction(async (tx) => {
      await tx.arFiche.update({ where: { id: fiche.id }, data: { deletedAt: new Date() } });
      await this.recordAudit(
        actor,
        fiche.space.schoolId,
        AuditAction.AR_FICHE_DELETED,
        fiche.id,
        { title: fiche.title, spaceId: fiche.spaceId },
        auditContext,
        tx,
      );
    });
  }

  async uploadReferenceImage(
    actor: AuthenticatedUser,
    id: string,
    file: UploadedFile | undefined,
    auditContext: AuditRequestContext = SYSTEM_AUDIT_CONTEXT,
  ): Promise<ArFicheEntity> {
    const fiche = await this.findManageable(actor, id);
    const image = await prepareArImage(file, this.antivirus, this.imageConversion);
    const key = `ar/fiches/${fiche.id}/reference-${randomUUID()}.${image.extension}`;
    const previousKey = fiche.referenceImageKey ?? null;
    await this.storage.save(key, image.buffer);
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.arFiche.update({
          where: { id: fiche.id },
          data: { referenceImageKey: key, referenceImageMimeType: image.mimeType },
        });
        await this.recordAudit(
          actor,
          fiche.space.schoolId,
          AuditAction.AR_FICHE_IMAGE_UPDATED,
          fiche.id,
          { image: 'custom' },
          auditContext,
          tx,
        );
      });
    } catch (err) {
      await this.storage.delete(key).catch(() => {});
      throw err;
    }
    if (previousKey && previousKey !== key) {
      await this.storage.delete(previousKey).catch(() => {});
    }
    return this.getAdmin(actor, fiche.id);
  }

  async deleteReferenceImage(
    actor: AuthenticatedUser,
    id: string,
    auditContext: AuditRequestContext = SYSTEM_AUDIT_CONTEXT,
  ): Promise<ArFicheEntity> {
    const fiche = await this.findManageable(actor, id);
    const previousKey = fiche.referenceImageKey ?? null;
    await this.prisma.$transaction(async (tx) => {
      await tx.arFiche.update({
        where: { id: fiche.id },
        data: { referenceImageKey: null, referenceImageMimeType: null },
      });
      await this.recordAudit(
        actor,
        fiche.space.schoolId,
        AuditAction.AR_FICHE_IMAGE_UPDATED,
        fiche.id,
        { image: null },
        auditContext,
        tx,
      );
    });
    if (previousKey) await this.storage.delete(previousKey).catch(() => {});
    return this.getAdmin(actor, fiche.id);
  }

  async openAdminReferenceImage(actor: AuthenticatedUser, id: string): Promise<AvatarStreamPayload> {
    const fiche = await this.findManageable(actor, id);
    return openAvatarStream(this.storage, fiche.referenceImageKey, fiche.updatedAt);
  }

  // ---------------------------------------------------------------------------------------------
  // Mobile AR side (ar:use)
  // ---------------------------------------------------------------------------------------------

  async listAssist(actor: AuthenticatedUser, query: ListAssistFichesQueryDto): Promise<ArFicheEntity[]> {
    const base = visiblePublishedArFicheWhere(actor);
    const where: Prisma.ArFicheWhereInput = query.spaceId
      ? { AND: [base, { spaceId: query.spaceId }] }
      : base;
    const rows = await this.prisma.arFiche.findMany({
      where,
      include: AR_FICHE_INCLUDE,
      orderBy: [{ title: 'asc' }, { id: 'asc' }],
    });
    return rows.map((row) => this.toEntity(row, 'assist'));
  }

  async getAssist(actor: AuthenticatedUser, id: string): Promise<ArFicheEntity> {
    return this.toEntity(await this.findVisiblePublished(actor, id), 'assist');
  }

  async getAssistByMarker(actor: AuthenticatedUser, rawCode: string): Promise<ArFicheEntity> {
    const code = normalizeMarkerCode(rawCode);
    if (!code) throw new BadRequestException('Invalid AR marker code');
    const row = await this.prisma.arFiche.findFirst({
      where: { AND: [visiblePublishedArFicheWhere(actor), { markerCode: code }] },
      include: AR_FICHE_INCLUDE,
    });
    if (!row) throw new NotFoundException('AR fiche not found');
    return this.toEntity(row, 'assist');
  }

  async openAssistReferenceImage(actor: AuthenticatedUser, id: string): Promise<AvatarStreamPayload> {
    const row = await this.findVisiblePublished(actor, id);
    return openAvatarStream(this.storage, row.referenceImageKey, row.updatedAt);
  }

  async search(actor: AuthenticatedUser, ficheId: string, dto: ArSearchDto): Promise<ArEvidenceEntity> {
    const fiche = await this.findVisiblePublished(actor, ficheId);
    return this.evidenceFor(actor, fiche.spaceId, dto.q, {});
  }

  async stepEvidence(actor: AuthenticatedUser, ficheId: string, stepId: string): Promise<ArEvidenceEntity> {
    const fiche = await this.findVisiblePublished(actor, ficheId);
    const step = fiche.steps.find((candidate) => candidate.id === stepId);
    if (!step) throw new NotFoundException('AR step not found');
    const query = (step.evidenceQuery?.trim() || `${step.title} ${step.instruction}`)
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 200);
    if (query.length < 2) {
      throw new BadRequestException('This step has no text to search for evidence');
    }
    return this.evidenceFor(actor, fiche.spaceId, query, {
      documentId: step.evidenceDocumentId,
      versionId: step.evidenceVersionId,
      pageOrImageId: step.evidencePageOrImageId,
    });
  }

  // ---------------------------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------------------------

  private async findManageable(actor: AuthenticatedUser, id: string): Promise<ArFicheRow> {
    const fiche = await this.prisma.arFiche.findFirst({
      where: { id, deletedAt: null },
      include: AR_FICHE_INCLUDE,
    });
    if (!fiche) throw new NotFoundException('AR fiche not found');
    assertCanManageAr(actor, fiche.space.schoolId);
    return fiche;
  }

  private async findVisiblePublished(actor: AuthenticatedUser, id: string): Promise<ArFicheRow> {
    const fiche = await this.prisma.arFiche.findFirst({
      where: { AND: [visiblePublishedArFicheWhere(actor), { id }] },
      include: AR_FICHE_INCLUDE,
    });
    if (!fiche) throw new NotFoundException('AR fiche not found');
    return fiche;
  }

  private async evidenceFor(
    actor: AuthenticatedUser,
    spaceId: string,
    query: string,
    prefs: EvidencePreferences,
  ): Promise<ArEvidenceEntity> {
    const searchQuery = { q: query, spaceId, limit: 10 } as SearchQueryDto;
    const result = await this.searchService.search(actor, searchQuery);
    const passages: ArPassageEntity[] = [];
    for (const doc of result.data) {
      for (const passage of doc.passages) {
        passages.push(
          new ArPassageEntity({
            documentId: doc.documentId,
            documentTitle: doc.title,
            versionId: passage.versionId,
            versionNumber: null,
            mimeType: doc.mimeType,
            pageNumber: passage.pageNumber,
            pageOrImageId: passage.pageOrImageId,
            sectionTitle: passage.sectionTitle,
            excerpt: passage.excerpt,
            zone: passage.zone,
          }),
        );
      }
    }
    const versionIds = [...new Set(passages.map((p) => p.versionId))];
    if (versionIds.length > 0) {
      const versions = await this.prisma.documentVersion.findMany({
        where: { id: { in: versionIds } },
        select: { id: true, versionNo: true },
      });
      const numbers = new Map(versions.map((v) => [v.id, v.versionNo]));
      for (const passage of passages) {
        passage.versionNumber = numbers.get(passage.versionId) ?? null;
      }
    }
    const score = (p: ArPassageEntity): number =>
      (prefs.documentId && p.documentId.toLowerCase() === prefs.documentId.toLowerCase() ? 4 : 0) +
      (prefs.versionId && p.versionId.toLowerCase() === prefs.versionId.toLowerCase() ? 2 : 0) +
      (prefs.pageOrImageId && p.pageOrImageId === prefs.pageOrImageId ? 1 : 0);
    passages.sort((a, b) => score(b) - score(a));
    return new ArEvidenceEntity({
      query,
      found: passages.length > 0,
      passages: passages.slice(0, AR_EVIDENCE_PASSAGES_MAX),
    });
  }

  private sanitizeSteps(steps: readonly ArStepDto[] | undefined): SanitizedStep[] {
    return (steps ?? []).map((step) => {
      let marker: ArMarkerOverlay | null = null;
      if (step.marker !== undefined) {
        marker = sanitizeMarkerOverlay(step.marker);
        if (!marker) {
          throw new BadRequestException('Each step marker needs at least one finite coordinate or a label');
        }
      }
      return {
        title: step.title,
        instruction: step.instruction ?? '',
        warning: step.warning?.trim() || null,
        marker,
        evidenceQuery: step.evidenceQuery?.trim() || null,
        evidenceDocumentId: step.evidenceDocumentId ?? null,
        evidenceVersionId: step.evidenceVersionId ?? null,
        evidencePageOrImageId: step.evidencePageOrImageId?.trim() || null,
      };
    });
  }

  private rowToSanitizedStep(row: ArFicheRow['steps'][number]): SanitizedStep {
    return {
      title: row.title,
      instruction: row.instruction,
      warning: row.warning,
      marker: (row.markerJson as ArMarkerOverlay | null) ?? null,
      evidenceQuery: row.evidenceQuery,
      evidenceDocumentId: row.evidenceDocumentId,
      evidenceVersionId: row.evidenceVersionId,
      evidencePageOrImageId: row.evidencePageOrImageId,
    };
  }

  private async validateEvidenceReferences(spaceId: string, steps: readonly SanitizedStep[]): Promise<void> {
    const documentIds = [...new Set(steps.map((s) => s.evidenceDocumentId).filter((id): id is string => !!id))];
    if (documentIds.length > 0) {
      const docs = await this.prisma.document.findMany({
        where: { id: { in: documentIds }, spaceId, deletedAt: null },
        select: { id: true },
      });
      const found = new Set(docs.map((d) => d.id));
      const missing = documentIds.filter((id) => !found.has(id));
      if (missing.length > 0) {
        throw new BadRequestException(
          `Evidence document not found in the fiche space: ${missing.join(', ')}`,
        );
      }
    }
    const versionIds = [...new Set(steps.map((s) => s.evidenceVersionId).filter((id): id is string => !!id))];
    if (versionIds.length > 0) {
      const versions = await this.prisma.documentVersion.findMany({
        where: { id: { in: versionIds }, document: { deletedAt: null, spaceId } },
        select: { id: true, documentId: true },
      });
      const byId = new Map(versions.map((v) => [v.id, v.documentId]));
      for (const step of steps) {
        if (!step.evidenceVersionId) continue;
        const documentId = byId.get(step.evidenceVersionId);
        if (!documentId) {
          throw new BadRequestException(`Evidence version not found in the fiche space: ${step.evidenceVersionId}`);
        }
        if (step.evidenceDocumentId && documentId !== step.evidenceDocumentId) {
          throw new BadRequestException('Evidence version does not belong to the step evidence document');
        }
      }
    }
  }

  private async generateUniqueMarkerCode(): Promise<string> {
    for (let attempt = 0; attempt < 8; attempt++) {
      const code = generateMarkerCode();
      const existing = await this.prisma.arFiche.findUnique({
        where: { markerCode: code },
        select: { id: true },
      });
      if (!existing) return code;
    }
    throw new BadRequestException('Could not generate a unique AR marker code');
  }

  private toStepData(step: SanitizedStep, position: number) {
    return {
      position,
      title: step.title,
      instruction: step.instruction,
      warning: step.warning,
      markerJson: step.marker === null ? Prisma.JsonNull : (step.marker as Prisma.InputJsonValue),
      evidenceQuery: step.evidenceQuery,
      evidenceDocumentId: step.evidenceDocumentId,
      evidenceVersionId: step.evidenceVersionId,
      evidencePageOrImageId: step.evidencePageOrImageId,
    };
  }

  private toSummaryFields(row: ArFicheRow, imageBase: FicheImageBase) {
    return {
      id: row.id,
      spaceId: row.spaceId,
      spaceName: row.space.name,
      schoolId: row.space.schoolId,
      schoolName: row.space.school.name,
      title: row.title,
      description: row.description,
      status: row.status,
      markerCode: row.markerCode,
      markerUri: buildMarkerUri(row.markerCode),
      referenceImageUrl: row.referenceImageKey
        ? imageBase === 'admin'
          ? `/ar/fiches/${row.id}/reference-image`
          : `/ar/assist/fiches/${row.id}/reference-image`
        : null,
      stepCount: row.steps.length,
      updatedAt: row.updatedAt,
    };
  }

  private toSummary(row: ArFicheRow, imageBase: FicheImageBase): ArFicheSummaryEntity {
    return new ArFicheSummaryEntity(this.toSummaryFields(row, imageBase));
  }

  private toEntity(row: ArFicheRow, imageBase: FicheImageBase): ArFicheEntity {
    return new ArFicheEntity({
      ...this.toSummaryFields(row, imageBase),
      createdById: row.createdById,
      createdAt: row.createdAt,
      steps: row.steps.map(
        (step) =>
          new ArStepEntity({
            id: step.id,
            position: step.position,
            title: step.title,
            instruction: step.instruction,
            warning: step.warning,
            marker: (step.markerJson as ArMarkerOverlay | null) ?? null,
            evidenceQuery: step.evidenceQuery,
            evidenceDocumentId: step.evidenceDocumentId,
            evidenceVersionId: step.evidenceVersionId,
            evidencePageOrImageId: step.evidencePageOrImageId,
          }),
      ),
    });
  }

  private recordAudit(
    actor: AuthenticatedUser,
    schoolId: string | null,
    action: (typeof AuditAction)[keyof typeof AuditAction],
    entityId: string,
    details: Record<string, unknown>,
    auditContext: AuditRequestContext,
    tx: Prisma.TransactionClient,
  ): Promise<unknown> {
    return this.audit.record(
      {
        category: AuditCategory.AR,
        action,
        actor: { userId: actor.id, role: actor.role, schoolId: schoolId ?? actor.schoolId },
        entity: { type: 'ar_fiche', id: entityId },
        details,
        context: auditContext,
      },
      tx,
    );
  }
}

/** Exposed for tests: the allowed statuses of a fiche. */
export const AR_FICHE_STATUS_VALUES = AR_FICHE_STATUSES;
