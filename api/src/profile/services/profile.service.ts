import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
  PayloadTooLargeException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { AuditEvents } from '../../audit/builders/audit-events.builder.js';
import { AuditService } from '../../audit/services/audit.service.js';
import { SYSTEM_AUDIT_CONTEXT, type AuditRequestContext } from '../../audit/utils/audit-request-context.util.js';
import { ActiveSessionEntity } from '../../auth/entities/index.js';
import { SessionService } from '../../auth/services/session.service.js';
import type { AuthenticatedUser } from '../../auth/types/authenticated-user.js';
import { ACTIVE_ASSIGNMENT } from '../../auth/utils/active-assignment.util.js';
import { hasAdminAccess, type ClassifiableRole } from '../../auth/utils/admin-role.util.js';
import { grantsPermission } from '../../auth/utils/permission-rules.util.js';
import { PrismaService } from '../../database/prisma.service.js';
import type { UploadedFile } from '../../documents/interfaces/index.js';
import { AntivirusService } from '../../documents/services/antivirus.service.js';
import { ImageConversionService } from '../../documents/services/image-conversion.service.js';
import { ACTIVE_DOCUMENT, ACTIVE_SPACE } from '../../documents/utils/active-space.util.js';
import { STORAGE_SERVICE } from '../../storage/storage.constants.js';
import type { StorageService } from '../../storage/storage.service.js';
import {
  AVATAR_MAX_FILE_SIZE_BYTES,
  type AvatarStreamPayload,
  detectAvatarImageType,
  openAvatarStream,
} from '../../storage/utils/avatar-stream.util.js';
import { buildAvatarStorageKey, buildAvatarUrl } from '../../storage/utils/storage-key.util.js';
import type { UpdateMyProfileDto } from '../dto/index.js';
import {
  AvatarUpdateResultEntity,
  type DocumentManagerProfileSummaryEntity,
  type PlatformProfileSummaryEntity,
  type PortalUserType,
  type ProfileSchoolEntity,
  type SchoolAdminProfileSummaryEntity,
  UserProfileEntity,
} from '../entities/index.js';

@Injectable()
export class ProfileService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sessions: SessionService,
    private readonly audit: AuditService,
    private readonly antivirusService: AntivirusService,
    private readonly imageConversionService: ImageConversionService,
    @Inject(STORAGE_SERVICE) private readonly storageService: StorageService,
  ) {}

  /** Returns the signed-in user's complete profile tailored to their portal user type (#393). */
  async getMyProfile(actor: AuthenticatedUser): Promise<UserProfileEntity> {
    const user = await this.prisma.user.findUnique({
      where: { id: actor.id },
      include: {
        assignments: {
          where: ACTIVE_ASSIGNMENT,
          orderBy: { createdAt: 'asc' },
          include: {
            school: {
              select: {
                id: true,
                name: true,
                status: true,
                domains: { orderBy: { domain: 'asc' }, select: { domain: true } },
              },
            },
            role: {
              include: {
                rolePermissions: {
                  include: { permission: { select: { code: true } } },
                },
              },
            },
            group: { select: { id: true, name: true } },
          },
        },
        groupMemberships: {
          where: { group: { deletedAt: null } },
          orderBy: { createdAt: 'asc' },
          include: {
            group: {
              select: {
                id: true,
                name: true,
                type: true,
                schoolId: true,
                school: { select: { name: true } },
              },
            },
          },
        },
      },
    });

    if (!user) {
      throw new NotFoundException(`User with ID ${actor.id} not found`);
    }

    const assignments = user.assignments.map((a) => ({
      id: a.id,
      role: a.role.name,
      roleId: a.roleId,
      scope: a.role.scope,
      schoolId: a.schoolId,
      schoolName: a.school?.name ?? null,
      schoolStatus: a.school?.status ?? null,
      groupId: a.groupId,
      groupName: a.group?.name ?? null,
      permissions: a.role.rolePermissions.map((rp) => rp.permission.code).sort(),
    }));

    const permissions = [...new Set(assignments.flatMap((a) => a.permissions))].sort();
    const roles = [...new Set(assignments.map((a) => a.role))];
    const classifiableRoles: ClassifiableRole[] = assignments.map((a) => ({
      scope: a.scope,
      permissions: a.permissions,
    }));

    const portalUserType = classifyPortalUserType(classifiableRoles, permissions);
    const { label: portalUserTypeLabel, description: portalScopeDescription } =
      describePortalUserType(portalUserType);

    const schoolsMap = new Map<string, ProfileSchoolEntity>();
    for (const a of user.assignments) {
      if (!a.school) continue;
      const existing = schoolsMap.get(a.school.id);
      if (existing) {
        if (!existing.roles.includes(a.role.name)) {
          existing.roles.push(a.role.name);
        }
        continue;
      }
      schoolsMap.set(a.school.id, {
        id: a.school.id,
        name: a.school.name,
        status: a.school.status,
        roles: [a.role.name],
        allowedDomains: a.school.domains.map((d) => d.domain),
      });
    }
    const schools = [...schoolsMap.values()].sort((a, b) => a.name.localeCompare(b.name));

    const activeSessions = await this.sessions.listActive(user.id);

    const [platformSummary, schoolAdminSummary, documentManagerSummary] = await Promise.all([
      portalUserType === 'platform_admin' ? this.buildPlatformSummary() : Promise.resolve(undefined),
      portalUserType === 'school_admin'
        ? this.buildSchoolAdminSummary(assignments, schools)
        : Promise.resolve(undefined),
      portalUserType === 'document_staff'
        ? this.buildDocumentManagerSummary(assignments, schools)
        : Promise.resolve(undefined),
    ]);

    return new UserProfileEntity({
      id: user.id,
      email: user.email,
      fullName: user.fullName,
      authProvider: user.authProvider,
      status: user.status,
      hasPassword: user.passwordHash !== null,
      googleLinked: user.googleSub !== null,
      avatarUrl: buildAvatarUrl(user.avatarKey),
      portalUserType,
      portalUserTypeLabel,
      portalScopeDescription,
      isPlatformAdmin: portalUserType === 'platform_admin',
      roles,
      permissions,
      assignments,
      schools,
      groups: user.groupMemberships.map((m) => ({
        groupId: m.group.id,
        groupName: m.group.name,
        groupType: m.group.type,
        schoolId: m.group.schoolId,
        schoolName: m.group.school.name,
      })),
      sessions: activeSessions.map((s) => ActiveSessionEntity.from(s, actor.sessionId)),
      ...(platformSummary ? { platformSummary } : {}),
      ...(schoolAdminSummary ? { schoolAdminSummary } : {}),
      ...(documentManagerSummary ? { documentManagerSummary } : {}),
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
    });
  }

  /** Updates the signed-in user's own display name (`PATCH /profile`, #393). */
  async updateMyProfile(
    actor: AuthenticatedUser,
    dto: UpdateMyProfileDto,
    auditContext: AuditRequestContext = SYSTEM_AUDIT_CONTEXT,
  ): Promise<UserProfileEntity> {
    const nextFullName = dto.fullName.trim();
    if (!nextFullName) {
      throw new BadRequestException('Full name cannot be empty');
    }

    await this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM users WHERE id = ${actor.id} FOR UPDATE
      `;
      if (locked.length === 0) {
        throw new NotFoundException(`User with ID ${actor.id} not found`);
      }

      const fresh = await tx.user.findUniqueOrThrow({
        where: { id: actor.id },
        include: { assignments: { where: ACTIVE_ASSIGNMENT, select: { schoolId: true, role: { select: { scope: true } } } } },
      });

      if (fresh.fullName === nextFullName) {
        return;
      }

      await tx.user.update({
        where: { id: actor.id },
        data: { fullName: nextFullName },
      });

      await this.audit.record(
        AuditEvents.userUpdated(
          {
            userId: fresh.id,
            email: fresh.email,
            schoolId: auditSchoolForSelf(fresh.assignments),
            changes: {
              fullName: { before: fresh.fullName, after: nextFullName },
            },
            updatedBy: { userId: actor.id, role: actor.role, schoolId: actor.schoolId },
          },
          auditContext,
        ),
        tx,
      );
    });

    return this.getMyProfile(actor);
  }

  /**
   * Validates and stores a profile picture in the `avatars/` storage folder (`POST /profile/avatar`, #393).
   * Only the relative storage key is saved in `users.avatar_key`; image binaries are never stored in MySQL.
   */
  async uploadMyAvatar(
    actor: AuthenticatedUser,
    file: UploadedFile | undefined,
    auditContext: AuditRequestContext = SYSTEM_AUDIT_CONTEXT,
  ): Promise<AvatarUpdateResultEntity> {
    if (!file || !file.buffer || file.buffer.length === 0) {
      throw new BadRequestException('An image file must be uploaded under the "file" field');
    }

    if (file.buffer.length > AVATAR_MAX_FILE_SIZE_BYTES) {
      throw new PayloadTooLargeException(
        `Profile picture size (${file.buffer.length} bytes) exceeds the maximum allowed size of 5 MB`,
      );
    }

    const detected = detectAvatarImageType(file.buffer);
    if (!detected) {
      throw new BadRequestException(
        'Unsupported profile picture format. Allowed formats: JPEG, PNG, WebP, and HEIC.',
      );
    }

    const scanResult = await this.antivirusService.scanBuffer(file.buffer);
    if (scanResult.isInfected) {
      const virus = scanResult.virusName ?? 'Eicar-Test-Signature';
      throw new BadRequestException(`Malware detected: image is infected with ${virus}`);
    }

    let payloadBuffer = file.buffer;
    let extension: string = detected.extension;
    if (detected.mimeType === 'image/heic') {
      const converted = await this.imageConversionService.prepareImageForOcr(
        file.buffer,
        detected.mimeType,
      );
      payloadBuffer = converted.buffer;
      extension = converted.extension;
    }

    const newKey = buildAvatarStorageKey({
      userId: actor.id,
      imageId: randomUUID(),
      extension,
    });

    await this.storageService.save(newKey, payloadBuffer);

    let previousKey: string | null = null;
    let updatedAt: Date;

    try {
      const result = await this.prisma.$transaction(async (tx) => {
        const locked = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM users WHERE id = ${actor.id} FOR UPDATE
        `;
        if (locked.length === 0) {
          throw new NotFoundException(`User with ID ${actor.id} not found`);
        }

        const fresh = await tx.user.findUniqueOrThrow({
          where: { id: actor.id },
          include: { assignments: { where: ACTIVE_ASSIGNMENT, select: { schoolId: true, role: { select: { scope: true } } } } },
        });
        previousKey = fresh.avatarKey ?? null;

        const saved = await tx.user.update({
          where: { id: actor.id },
          data: { avatarKey: newKey },
        });

        await this.audit.record(
          AuditEvents.userUpdated(
            {
              userId: saved.id,
              email: saved.email,
              schoolId: auditSchoolForSelf(fresh.assignments),
              changes: {
                avatar: { before: previousKey ? 'custom' : null, after: 'custom' },
              },
              updatedBy: { userId: actor.id, role: actor.role, schoolId: actor.schoolId },
            },
            auditContext,
          ),
          tx,
        );

        return saved.updatedAt;
      });
      updatedAt = result;
    } catch (err) {
      await this.storageService.delete(newKey).catch(() => {});
      throw err;
    }

    if (previousKey && previousKey !== newKey) {
      await this.storageService.delete(previousKey).catch(() => {});
    }

    return new AvatarUpdateResultEntity({
      avatarUrl: buildAvatarUrl(newKey),
      updatedAt,
    });
  }

  /** Removes the signed-in user's profile picture from DB reference and storage folder (`DELETE /profile/avatar`). */
  async deleteMyAvatar(
    actor: AuthenticatedUser,
    auditContext: AuditRequestContext = SYSTEM_AUDIT_CONTEXT,
  ): Promise<AvatarUpdateResultEntity> {
    let previousKey: string | null = null;

    const updatedAt = await this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM users WHERE id = ${actor.id} FOR UPDATE
      `;
      if (locked.length === 0) {
        throw new NotFoundException(`User with ID ${actor.id} not found`);
      }

      const fresh = await tx.user.findUniqueOrThrow({
        where: { id: actor.id },
        include: { assignments: { where: ACTIVE_ASSIGNMENT, select: { schoolId: true, role: { select: { scope: true } } } } },
      });

      if (!fresh.avatarKey) {
        return fresh.updatedAt;
      }

      previousKey = fresh.avatarKey;
      const saved = await tx.user.update({
        where: { id: actor.id },
        data: { avatarKey: null },
      });

      await this.audit.record(
        AuditEvents.userUpdated(
          {
            userId: saved.id,
            email: saved.email,
            schoolId: auditSchoolForSelf(fresh.assignments),
            changes: {
              avatar: { before: 'custom', after: null },
            },
            updatedBy: { userId: actor.id, role: actor.role, schoolId: actor.schoolId },
          },
          auditContext,
        ),
        tx,
      );

      return saved.updatedAt;
    });

    if (previousKey) {
      await this.storageService.delete(previousKey).catch(() => {});
    }

    return new AvatarUpdateResultEntity({
      avatarUrl: null,
      updatedAt,
    });
  }

  /** Streams the signed-in user's own stored profile picture (`GET /profile/avatar`). */
  async getMyAvatarStream(actor: AuthenticatedUser): Promise<AvatarStreamPayload> {
    const user = await this.prisma.user.findUnique({
      where: { id: actor.id },
      select: { avatarKey: true, updatedAt: true },
    });
    if (!user) {
      throw new NotFoundException(`User with ID ${actor.id} not found`);
    }
    return openAvatarStream(this.storageService, user.avatarKey, user.updatedAt);
  }

  private async buildPlatformSummary(): Promise<PlatformProfileSummaryEntity> {
    const now = new Date();
    const [
      schoolsGrouped,
      schoolsList,
      usersGrouped,
      rolesTotal,
      groupsTotal,
      spacesTotal,
      documentsTotal,
      activeSessionsTotal,
    ] = await Promise.all([
      this.prisma.school.groupBy({ by: ['status'], _count: true }),
      this.prisma.school.findMany({
        orderBy: { name: 'asc' },
        select: {
          id: true,
          name: true,
          status: true,
          domains: { orderBy: { domain: 'asc' }, select: { domain: true } },
        },
      }),
      this.prisma.user.groupBy({ by: ['status'], _count: true }),
      this.prisma.role.count(),
      this.prisma.group.count({ where: { deletedAt: null } }),
      this.prisma.space.count({ where: ACTIVE_SPACE }),
      this.prisma.document.count({ where: ACTIVE_DOCUMENT }),
      this.prisma.session.count({ where: { revokedAt: null, expiresAt: { gt: now } } }),
    ]);

    const schoolCount = (status: string) => schoolsGrouped.find((g) => g.status === status)?._count ?? 0;
    const userCount = (status: string) => usersGrouped.find((g) => g.status === status)?._count ?? 0;

    return {
      schoolsTotal: schoolsGrouped.reduce((sum, g) => sum + g._count, 0),
      schoolsActive: schoolCount('active'),
      schoolsDeactivated: schoolCount('deactivated'),
      usersTotal: usersGrouped.reduce((sum, g) => sum + g._count, 0),
      usersActive: userCount('ACTIVE'),
      usersInvited: userCount('INVITED'),
      usersSuspended: userCount('SUSPENDED'),
      rolesTotal,
      groupsTotal,
      spacesTotal,
      documentsTotal,
      activeSessionsTotal,
      governedSchools: schoolsList.map((s) => ({
        schoolId: s.id,
        schoolName: s.name,
        schoolStatus: s.status,
        allowedDomains: s.domains.map((d) => d.domain),
      })),
    };
  }

  private async buildSchoolAdminSummary(
    assignments: Array<{
      role: string;
      schoolId: string;
    }>,
    schools: ProfileSchoolEntity[],
  ): Promise<SchoolAdminProfileSummaryEntity> {
    const perSchool = await Promise.all(
      schools.map(async (school) => {
        const assignment = assignments.find((a) => a.schoolId === school.id);
        const [usersCount, groupsCount, spacesCount, documentsCount] = await Promise.all([
          this.prisma.user.count({
            where: { assignments: { some: { schoolId: school.id, ...ACTIVE_ASSIGNMENT } } },
          }),
          this.prisma.group.count({ where: { schoolId: school.id, deletedAt: null } }),
          this.prisma.space.count({ where: { schoolId: school.id, deletedAt: null } }),
          this.prisma.document.count({
            where: { ...ACTIVE_DOCUMENT, space: { schoolId: school.id, ...ACTIVE_SPACE } },
          }),
        ]);
        return {
          schoolId: school.id,
          schoolName: school.name,
          schoolStatus: school.status,
          role: assignment?.role ?? school.roles[0] ?? 'SCHOOL_ADMIN',
          allowedDomains: school.allowedDomains,
          usersCount,
          groupsCount,
          spacesCount,
          documentsCount,
        };
      }),
    );

    const totals = perSchool.reduce(
      (acc, item) => ({
        usersCount: acc.usersCount + item.usersCount,
        groupsCount: acc.groupsCount + item.groupsCount,
        spacesCount: acc.spacesCount + item.spacesCount,
        documentsCount: acc.documentsCount + item.documentsCount,
      }),
      { usersCount: 0, groupsCount: 0, spacesCount: 0, documentsCount: 0 },
    );

    return { schools: perSchool, totals };
  }

  private async buildDocumentManagerSummary(
    assignments: Array<{
      role: string;
      schoolId: string;
      permissions: string[];
    }>,
    schools: ProfileSchoolEntity[],
  ): Promise<DocumentManagerProfileSummaryEntity> {
    const managedSchools = schools.filter((school) =>
      assignments.some(
        (a) =>
          a.schoolId === school.id &&
          (grantsPermission(a.permissions, 'documents:manage') ||
            a.permissions.includes('documents.manage')),
      ),
    );
    const targetSchools = managedSchools.length > 0 ? managedSchools : schools;
    const targetSchoolIds = targetSchools.map((s) => s.id);

    const [perSchool, rawSpaces] = await Promise.all([
      Promise.all(
        targetSchools.map(async (school) => {
          const assignment = assignments.find((a) => a.schoolId === school.id);
          const [spacesCount, documentsCount, publishedDocumentsCount, processingErrorsCount] =
            await Promise.all([
              this.prisma.space.count({ where: { schoolId: school.id, deletedAt: null } }),
              this.prisma.document.count({
                where: { ...ACTIVE_DOCUMENT, space: { schoolId: school.id, ...ACTIVE_SPACE } },
              }),
              this.prisma.document.count({
                where: {
                  ...ACTIVE_DOCUMENT,
                  space: { schoolId: school.id, ...ACTIVE_SPACE },
                  access: { some: {} },
                },
              }),
              this.prisma.document.count({
                where: {
                  ...ACTIVE_DOCUMENT,
                  space: { schoolId: school.id, ...ACTIVE_SPACE },
                  currentVersion: { status: 'error' },
                },
              }),
            ]);

          return {
            schoolId: school.id,
            schoolName: school.name,
            schoolStatus: school.status,
            role: assignment?.role ?? school.roles[0] ?? 'CONTENT_MANAGER',
            spacesCount,
            documentsCount,
            publishedDocumentsCount,
            processingErrorsCount,
          };
        }),
      ),
      targetSchoolIds.length > 0
        ? this.prisma.space.findMany({
            where: { schoolId: { in: targetSchoolIds }, ...ACTIVE_SPACE },
            orderBy: { name: 'asc' },
            select: {
              id: true,
              name: true,
              language: true,
              schoolId: true,
              school: { select: { name: true } },
              _count: { select: { documents: { where: ACTIVE_DOCUMENT } } },
            },
          })
        : Promise.resolve([]),
    ]);

    const totals = perSchool.reduce(
      (acc, item) => ({
        spacesCount: acc.spacesCount + item.spacesCount,
        documentsCount: acc.documentsCount + item.documentsCount,
        publishedDocumentsCount: acc.publishedDocumentsCount + item.publishedDocumentsCount,
        processingErrorsCount: acc.processingErrorsCount + item.processingErrorsCount,
      }),
      { spacesCount: 0, documentsCount: 0, publishedDocumentsCount: 0, processingErrorsCount: 0 },
    );

    return {
      multiSchool: perSchool.length > 1,
      schools: perSchool,
      managedSpaces: rawSpaces.map((sp) => ({
        spaceId: sp.id,
        spaceName: sp.name,
        language: sp.language,
        schoolId: sp.schoolId,
        schoolName: sp.school.name,
        documentsCount: sp._count.documents,
      })),
      totals,
    };
  }
}

export function classifyPortalUserType(
  roles: readonly ClassifiableRole[],
  permissions: readonly string[],
): PortalUserType {
  const isPlatform =
    roles.some((r) => r.scope === 'platform') ||
    permissions.includes('system:manage') ||
    permissions.includes('*');
  if (isPlatform) {
    return 'platform_admin';
  }
  if (hasAdminAccess(roles)) {
    return 'school_admin';
  }
  if (
    grantsPermission(permissions, 'documents:manage') ||
    permissions.includes('documents.manage')
  ) {
    return 'document_staff';
  }
  return 'other';
}

function describePortalUserType(type: PortalUserType): { label: string; description: string } {
  switch (type) {
    case 'platform_admin':
      return {
        label: 'Platform Administrator',
        description:
          'Full platform governance across all schools, users, roles, spaces, documents, monitoring, and system health.',
      };
    case 'school_admin':
      return {
        label: 'School Administrator',
        description:
          'Full administration scoped to your assigned institution, including users, groups, spaces, documents, conversations, metrics, and audit logs.',
      };
    case 'document_staff':
      return {
        label: 'Staff (Document Management)',
        description:
          'Focused web portal access to manage spaces, documents, versions, and publication rules within your assigned school(s).',
      };
    default:
      return {
        label: 'Standard Account',
        description: 'Standard Orvia account without web portal administrative privileges.',
      };
  }
}

function auditSchoolForSelf(
  assignments: ReadonlyArray<{ schoolId: string; role: { scope: string } }>,
): string | null {
  if (assignments.some((a) => a.role.scope === 'platform')) {
    return null;
  }
  const schoolIds = [...new Set(assignments.map((a) => a.schoolId).filter(Boolean))];
  return schoolIds.length === 1 ? schoolIds[0] : null;
}
