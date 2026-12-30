import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';

import { AuditAction, AuditCategory } from '../../audit/constants/audit-events.constants.js';
import { AuditService } from '../../audit/services/audit.service.js';
import {
  SYSTEM_AUDIT_CONTEXT,
  type AuditRequestContext,
} from '../../audit/utils/audit-request-context.util.js';
import type { AuthenticatedUser } from '../../auth/types/authenticated-user.js';
import { grantsPermission } from '../../auth/utils/permission-rules.util.js';
import { canInSchool, schoolIdFilter } from '../../auth/utils/school-scope.util.js';
import { PrismaService } from '../../database/prisma.service.js';
import type { UploadedFile } from '../../documents/interfaces/index.js';
import { AntivirusService } from '../../documents/services/antivirus.service.js';
import { ImageConversionService } from '../../documents/services/image-conversion.service.js';
import { ACTIVE_SPACE } from '../../documents/utils/active-space.util.js';
import { STORAGE_SERVICE } from '../../storage/storage.constants.js';
import type { StorageService } from '../../storage/storage.service.js';
import { openAvatarStream, type AvatarStreamPayload } from '../../storage/utils/avatar-stream.util.js';
import type {
  CreateArInterventionDto,
  ListAdminInterventionsQueryDto,
  ListAssistInterventionsQueryDto,
  UpdateArInterventionDto,
} from '../dto/ar.dto.js';
import {
  ArInterventionEntity,
  type ConfirmedArStepEntity,
  PaginatedArInterventionsEntity,
} from '../entities/ar.entities.js';
import { assertCanManageAr, visiblePublishedArFicheWhere } from '../utils/ar-access.util.js';
import { prepareArImage } from '../utils/ar-image.util.js';
import {
  NOT_JSON,
  parseJsonField,
  sanitizePhotoAnnotations,
  type ArPhotoAnnotation,
} from '../utils/ar.utils.js';

const INTERVENTION_INCLUDE = {
  fiche: {
    select: {
      id: true,
      title: true,
      spaceId: true,
      space: {
        select: {
          name: true,
          schoolId: true,
          school: { select: { name: true } },
        },
      },
    },
  },
  user: { select: { email: true, fullName: true } },
} satisfies Prisma.ArInterventionInclude;

type InterventionRow = Prisma.ArInterventionGetPayload<{ include: typeof INTERVENTION_INCLUDE }>;

function parseConfirmedSteps(raw: unknown): ConfirmedArStepEntity[] {
  if (!Array.isArray(raw)) return [];
  const out: ConfirmedArStepEntity[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const source = item as Record<string, unknown>;
    if (
      typeof source.stepId !== 'string' ||
      typeof source.title !== 'string' ||
      typeof source.position !== 'number' ||
      typeof source.confirmedAt !== 'string'
    ) {
      continue;
    }
    out.push({
      stepId: source.stepId,
      title: source.title,
      position: source.position,
      confirmedAt: source.confirmedAt,
    });
  }
  return out;
}

/**
 * AR field interventions (spec §8.1 steps 6): a mobile user starts an intervention on a visible published fiche,
 * confirms steps, adds a note and attaches an annotated photo; the device history lists own interventions and
 * the portal (`ar:manage`) lists the interventions of the schools it manages.
 */
@Injectable()
export class ArInterventionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly antivirus: AntivirusService,
    private readonly imageConversion: ImageConversionService,
    private readonly audit: AuditService,
    @Inject(STORAGE_SERVICE) private readonly storage: StorageService,
  ) {}

  async create(
    actor: AuthenticatedUser,
    dto: CreateArInterventionDto,
    auditContext: AuditRequestContext = SYSTEM_AUDIT_CONTEXT,
  ): Promise<ArInterventionEntity> {
    const fiche = await this.prisma.arFiche.findFirst({
      where: { AND: [visiblePublishedArFicheWhere(actor), { id: dto.ficheId }] },
      include: { space: { select: { schoolId: true } } },
    });
    if (!fiche) throw new NotFoundException('AR fiche not found');

    const created = await this.prisma.$transaction(async (tx) => {
      const row = await tx.arIntervention.create({
        data: { ficheId: fiche.id, userId: actor.id, deviceId: dto.deviceId ?? null },
        select: { id: true },
      });
      await this.recordAudit(
        actor,
        fiche.space.schoolId,
        row.id,
        { action: 'created', ficheId: fiche.id, status: 'in_progress' },
        auditContext,
        tx,
      );
      return row;
    });
    return this.getOwn(actor, created.id);
  }

  async listOwn(
    actor: AuthenticatedUser,
    query: ListAssistInterventionsQueryDto,
  ): Promise<PaginatedArInterventionsEntity> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const where: Prisma.ArInterventionWhereInput = { userId: actor.id };
    const [total, rows] = await Promise.all([
      this.prisma.arIntervention.count({ where }),
      this.prisma.arIntervention.findMany({
        where,
        include: INTERVENTION_INCLUDE,
        orderBy: [{ startedAt: 'desc' }, { id: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);
    return new PaginatedArInterventionsEntity({
      data: rows.map((row) => this.toEntity(row)),
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    });
  }

  async getOwn(actor: AuthenticatedUser, id: string): Promise<ArInterventionEntity> {
    const row = await this.prisma.arIntervention.findFirst({
      where: { id, userId: actor.id },
      include: INTERVENTION_INCLUDE,
    });
    if (!row) throw new NotFoundException('AR intervention not found');
    return this.toEntity(row);
  }

  async updateOwn(
    actor: AuthenticatedUser,
    id: string,
    dto: UpdateArInterventionDto,
    auditContext: AuditRequestContext = SYSTEM_AUDIT_CONTEXT,
  ): Promise<ArInterventionEntity> {
    const current = await this.prisma.arIntervention.findFirst({
      where: { id, userId: actor.id },
      include: {
        fiche: {
          include: {
            steps: { orderBy: { position: 'asc' } },
            space: { select: { schoolId: true } },
          },
        },
      },
    });
    if (!current) throw new NotFoundException('AR intervention not found');

    const data: Prisma.ArInterventionUpdateInput = {};
    let snapshot: ConfirmedArStepEntity[] | null = null;
    if (dto.confirmedStepIds !== undefined) {
      const existing = new Map(parseConfirmedSteps(current.confirmedSteps).map((s) => [s.stepId, s]));
      const stepsById = new Map(current.fiche.steps.map((step) => [step.id, step]));
      const seen = new Set<string>();
      snapshot = [];
      for (const rawId of dto.confirmedStepIds) {
        const stepId = rawId.trim();
        if (!stepId || seen.has(stepId)) continue;
        const step = stepsById.get(stepId);
        if (!step) throw new BadRequestException(`Unknown AR step: ${stepId}`);
        seen.add(stepId);
        snapshot.push(
          existing.get(stepId) ?? {
            stepId,
            title: step.title,
            position: step.position,
            confirmedAt: new Date().toISOString(),
          },
        );
      }
      data.confirmedSteps = snapshot as unknown as Prisma.InputJsonValue;
    }
    if (dto.note !== undefined) data.note = dto.note;
    if (dto.status !== undefined) {
      data.status = dto.status;
      if (dto.status === 'completed' || dto.status === 'aborted') {
        data.completedAt = current.completedAt ?? new Date();
      } else {
        data.completedAt = null;
      }
    }
    if (Object.keys(data).length > 0) {
      await this.prisma.$transaction(async (tx) => {
        await tx.arIntervention.update({ where: { id: current.id }, data });
        await this.recordAudit(
          actor,
          current.fiche.space.schoolId,
          current.id,
          {
            action: 'updated',
            ficheId: current.ficheId,
            status: dto.status ?? current.status,
            confirmedStepCount: snapshot ? snapshot.length : parseConfirmedSteps(current.confirmedSteps).length,
          },
          auditContext,
          tx,
        );
      });
    }
    return this.getOwn(actor, current.id);
  }

  async uploadPhoto(
    actor: AuthenticatedUser,
    id: string,
    file: UploadedFile | undefined,
    annotationsRaw: unknown,
    auditContext: AuditRequestContext = SYSTEM_AUDIT_CONTEXT,
  ): Promise<ArInterventionEntity> {
    const current = await this.prisma.arIntervention.findFirst({
      where: { id, userId: actor.id },
      include: { fiche: { select: { space: { select: { schoolId: true } } } } },
    });
    if (!current) throw new NotFoundException('AR intervention not found');

    const image = await prepareArImage(file, this.antivirus, this.imageConversion);
    let annotations: ArPhotoAnnotation[] | null = null;
    if (annotationsRaw !== undefined) {
      const parsed = parseJsonField(annotationsRaw);
      if (parsed === NOT_JSON || !Array.isArray(parsed)) {
        throw new BadRequestException('annotations must be a JSON array of { x, y, label }');
      }
      annotations = sanitizePhotoAnnotations(parsed) ?? [];
    }

    const key = `ar/interventions/${current.id}/${randomUUID()}.${image.extension}`;
    const previousKey = current.photoKey ?? null;
    await this.storage.save(key, image.buffer);
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.arIntervention.update({
          where: { id: current.id },
          data: {
            photoKey: key,
            photoMimeType: image.mimeType,
            ...(annotations !== null
              ? { photoAnnotations: annotations as unknown as Prisma.InputJsonValue }
              : {}),
          },
        });
        await this.recordAudit(
          actor,
          current.fiche.space.schoolId,
          current.id,
          {
            action: 'photo',
            ficheId: current.ficheId,
            annotations: annotations?.length ?? 0,
          },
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
    return this.getOwn(actor, current.id);
  }

  async listAdmin(
    actor: AuthenticatedUser,
    query: ListAdminInterventionsQueryDto,
  ): Promise<PaginatedArInterventionsEntity> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const allowed = schoolIdFilter(actor, 'ar:manage');
    if (query.schoolId && allowed && !allowed.in.includes(query.schoolId)) {
      throw new ForbiddenException('You do not have access to this school');
    }
    const spaceWhere: Prisma.SpaceWhereInput = { ...ACTIVE_SPACE };
    if (query.schoolId) spaceWhere.schoolId = query.schoolId;
    else if (allowed) spaceWhere.schoolId = { in: allowed.in };

    const fromDate = query.from ? new Date(query.from) : undefined;
    const toDate = query.to ? parseInclusiveToDate(query.to) : undefined;
    if (fromDate && toDate && fromDate > toDate) {
      throw new BadRequestException('from must not be after to');
    }

    const where: Prisma.ArInterventionWhereInput = {
      ...(query.userId ? { userId: query.userId } : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(fromDate || toDate
        ? {
            startedAt: {
              ...(fromDate ? { gte: fromDate } : {}),
              ...(toDate ? { lte: toDate } : {}),
            },
          }
        : {}),
      fiche: {
        ...(query.ficheId ? { id: query.ficheId } : {}),
        space: spaceWhere,
      },
    };
    const [total, rows] = await Promise.all([
      this.prisma.arIntervention.count({ where }),
      this.prisma.arIntervention.findMany({
        where,
        include: INTERVENTION_INCLUDE,
        orderBy: [{ startedAt: 'desc' }, { id: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);
    return new PaginatedArInterventionsEntity({
      data: rows.map((row) => this.toEntity(row)),
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    });
  }

  async getAdmin(actor: AuthenticatedUser, id: string): Promise<ArInterventionEntity> {
    const row = await this.prisma.arIntervention.findFirst({
      where: { id },
      include: INTERVENTION_INCLUDE,
    });
    if (!row) throw new NotFoundException('AR intervention not found');
    assertCanManageAr(actor, row.fiche.space.schoolId);
    return this.toEntity(row);
  }

  async openPhoto(actor: AuthenticatedUser, id: string): Promise<AvatarStreamPayload> {
    const row = await this.prisma.arIntervention.findFirst({
      where: { id },
      include: { fiche: { select: { space: { select: { schoolId: true } } } } },
    });
    if (!row) throw new NotFoundException('AR intervention not found');
    const isOwner = row.userId === actor.id && grantsPermission(actor.permissions, 'ar:use');
    const canManage = canInSchool(actor, 'ar:manage', row.fiche.space.schoolId);
    if (!isOwner && !canManage) {
      throw new ForbiddenException('You cannot access this intervention photo');
    }
    if (!row.photoKey) throw new NotFoundException('Photo not found');
    return openAvatarStream(this.storage, row.photoKey, row.updatedAt);
  }

  private toEntity(row: InterventionRow): ArInterventionEntity {
    const annotations = sanitizePhotoAnnotations(row.photoAnnotations) ?? [];
    return new ArInterventionEntity({
      id: row.id,
      ficheId: row.ficheId,
      ficheTitle: row.fiche.title,
      spaceId: row.fiche.spaceId,
      spaceName: row.fiche.space.name,
      schoolId: row.fiche.space.schoolId,
      schoolName: row.fiche.space.school.name,
      userId: row.userId,
      userEmail: row.user.email ?? null,
      userFullName: row.user.fullName ?? null,
      deviceId: row.deviceId,
      status: row.status,
      confirmedSteps: parseConfirmedSteps(row.confirmedSteps),
      note: row.note,
      photoUrl: row.photoKey ? `/ar/interventions/${row.id}/photo` : null,
      photoAnnotations: annotations,
      startedAt: row.startedAt,
      completedAt: row.completedAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    });
  }

  private recordAudit(
    actor: AuthenticatedUser,
    schoolId: string | null,
    entityId: string,
    details: Record<string, unknown>,
    auditContext: AuditRequestContext,
    tx: Prisma.TransactionClient,
  ): Promise<unknown> {
    return this.audit.record(
      {
        category: AuditCategory.AR,
        action: AuditAction.AR_INTERVENTION_RECORDED,
        actor: { userId: actor.id, role: actor.role, schoolId: schoolId ?? actor.schoolId },
        entity: { type: 'ar_intervention', id: entityId },
        details,
        context: auditContext,
      },
      tx,
    );
  }
}

function parseInclusiveToDate(raw: string): Date {
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw.trim())) {
    return new Date(`${raw.trim()}T23:59:59.999Z`);
  }
  return new Date(raw);
}
