import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SYSTEM_AUDIT_CONTEXT } from '../../audit/utils/audit-request-context.util.js';
import type { AuthenticatedUser, AuthRoleAssignment } from '../../auth/types/authenticated-user.js';
import { ACTIVE_ASSIGNMENT } from '../../auth/utils/active-assignment.util.js';
import type { SessionService } from '../../auth/services/session.service.js';
import type { AuditService } from '../../audit/services/audit.service.js';
import type { PrismaService } from '../../database/prisma.service.js';
import type { MailService } from '../../mail/mail.service.js';
import type { DomainValidationService } from './domain-validation.service.js';
import { IdentityAndAccessService } from './identity-and-access.service.js';

describe('IdentityAndAccessService - resendInvitation', () => {
  let service: IdentityAndAccessService;
  let prisma: {
    user: { findUnique: ReturnType<typeof vi.fn> };
    school: { findUnique: ReturnType<typeof vi.fn> };
    passwordSetupToken: {
      updateMany: ReturnType<typeof vi.fn>;
      create: ReturnType<typeof vi.fn>;
    };
    $transaction: ReturnType<typeof vi.fn>;
  };
  let audit: { record: ReturnType<typeof vi.fn> };
  let mail: {
    sendAdminInvitation: ReturnType<typeof vi.fn>;
    sendGoogleInvitation: ReturnType<typeof vi.fn>;
  };

  const actorWith = (id: string, ...assignments: AuthRoleAssignment[]): AuthenticatedUser => ({
    id,
    email: `${id}@school.edu`,
    fullName: id,
    status: 'ACTIVE',
    assignments,
    permissions: [...new Set(assignments.flatMap((a) => a.permissions))],
    schoolIds: assignments.map((a) => a.schoolId),
    isPlatformAdmin: assignments.some((a) => a.scope === 'platform'),
    role: assignments[0]?.role ?? null,
    schoolId: assignments[0]?.schoolId ?? null,
    sessionId: null,
  });

  const platformAdmin = actorWith('platform-admin', {
    role: 'PLATFORM_ADMIN',
    scope: 'platform',
    schoolId: 'sys',
    groupId: null,
    permissions: ['users:invite', 'users:read'],
  });

  const schoolAdminA = actorWith('admin-a', {
    role: 'SCHOOL_ADMIN',
    scope: 'school',
    schoolId: 'school-a',
    groupId: null,
    permissions: ['users:invite', 'users:read'],
  });

  const invitedUserRow = (overrides: Record<string, unknown> = {}) => ({
    id: 'user-1',
    email: 'invited@school-a.edu',
    fullName: 'Invited Person',
    authProvider: 'local',
    passwordHash: null,
    avatarKey: null,
    status: 'INVITED',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    assignments: [
      {
        schoolId: 'school-a',
        groupId: null,
        role: { name: 'SCHOOL_ADMIN', scope: 'school' },
        school: { name: 'School A' },
      },
    ],
    ...overrides,
  });

  beforeEach(() => {
    prisma = {
      user: { findUnique: vi.fn() },
      school: { findUnique: vi.fn().mockResolvedValue({ name: 'School A' }) },
      passwordSetupToken: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        create: vi.fn().mockResolvedValue({ id: 'tok-1' }),
      },
      $transaction: vi.fn().mockImplementation(async (cb: (tx: typeof prisma) => Promise<unknown>) => cb(prisma)),
    };
    audit = { record: vi.fn().mockResolvedValue({ id: 'audit-1' }) };
    mail = {
      sendAdminInvitation: vi.fn().mockResolvedValue({ sent: true, id: 'email-1' }),
      sendGoogleInvitation: vi.fn().mockResolvedValue({ sent: true, id: 'email-2' }),
    };

    service = new IdentityAndAccessService(
      prisma as unknown as PrismaService,
      audit as unknown as AuditService,
      {} as unknown as SessionService,
      {} as unknown as DomainValidationService,
      undefined,
      mail as unknown as MailService,
    );
  });

  it('throws 404 when the user does not exist', async () => {
    prisma.user.findUnique.mockResolvedValue(null);
    await expect(service.resendInvitation('missing', platformAdmin, SYSTEM_AUDIT_CONTEXT)).rejects.toThrow(
      NotFoundException,
    );
  });

  it('throws 409 when the user is not INVITED', async () => {
    prisma.user.findUnique.mockResolvedValue(invitedUserRow({ status: 'ACTIVE' }));
    await expect(service.resendInvitation('user-1', platformAdmin, SYSTEM_AUDIT_CONTEXT)).rejects.toThrow(
      ConflictException,
    );
  });

  it('forbids a school admin from resending to another school or a higher-level role', async () => {
    prisma.user.findUnique.mockResolvedValue(
      invitedUserRow({
        assignments: [
          {
            schoolId: 'school-b',
            groupId: null,
            role: { name: 'STUDENT', scope: 'group' },
            school: { name: 'School B' },
          },
        ],
      }),
    );
    await expect(service.resendInvitation('user-1', schoolAdminA, SYSTEM_AUDIT_CONTEXT)).rejects.toThrow(
      ForbiddenException,
    );

    prisma.user.findUnique.mockResolvedValue(
      invitedUserRow({
        assignments: [
          {
            schoolId: 'school-a',
            groupId: null,
            role: { name: 'PLATFORM_ADMIN', scope: 'platform' },
            school: { name: 'School A' },
          },
        ],
      }),
    );
    await expect(service.resendInvitation('user-1', schoolAdminA, SYSTEM_AUDIT_CONTEXT)).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('rotates unused setup tokens, records an audit event, and emails an invited local admin', async () => {
    prisma.user.findUnique.mockResolvedValue(invitedUserRow());
    const entity = await service.resendInvitation('user-1', schoolAdminA, SYSTEM_AUDIT_CONTEXT);

    expect(prisma.user.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'user-1' },
        include: {
          assignments: {
            where: ACTIVE_ASSIGNMENT,
            orderBy: { createdAt: 'asc' },
            include: { role: { select: { name: true, scope: true } }, school: { select: { name: true } } },
          },
        },
      }),
    );
    expect(prisma.passwordSetupToken.updateMany).toHaveBeenCalledWith({
      where: { userId: 'user-1', usedAt: null },
      data: { usedAt: expect.any(Date) },
    });
    expect(prisma.passwordSetupToken.create).toHaveBeenCalledWith({
      data: {
        userId: 'user-1',
        tokenHash: expect.any(String),
        expiresAt: expect.any(Date),
      },
    });
    expect(audit.record).toHaveBeenCalledTimes(1);
    expect(mail.sendAdminInvitation).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'invited@school-a.edu',
        roleName: 'SCHOOL_ADMIN',
        schoolName: 'School A',
        setupToken: entity.setupToken,
      }),
    );
    expect(entity.setupToken).toMatch(/^[0-9a-f]{64}$/);
    expect(entity.inviteEmailSent).toBe(true);
  });

  it('returns inviteEmailSent=false when mail delivery is not accepted', async () => {
    prisma.user.findUnique.mockResolvedValue(invitedUserRow());
    mail.sendAdminInvitation.mockResolvedValue({ sent: false, reason: 'not_configured' });

    const entity = await service.resendInvitation('user-1', schoolAdminA, SYSTEM_AUDIT_CONTEXT);
    expect(entity.setupToken).toMatch(/^[0-9a-f]{64}$/);
    expect(entity.inviteEmailSent).toBe(false);
  });

  it('records an audit event and sends a Google invite when authProvider is google', async () => {
    prisma.user.findUnique.mockResolvedValue(
      invitedUserRow({
        authProvider: 'google',
        assignments: [
          {
            schoolId: 'school-a',
            groupId: 'group-1',
            role: { name: 'STUDENT', scope: 'group' },
            school: { name: 'School A' },
          },
        ],
      }),
    );

    const entity = await service.resendInvitation('user-1', schoolAdminA, SYSTEM_AUDIT_CONTEXT);
    expect(prisma.passwordSetupToken.create).not.toHaveBeenCalled();
    expect(audit.record).toHaveBeenCalledTimes(1);
    expect(mail.sendGoogleInvitation).toHaveBeenCalledWith({
      to: 'invited@school-a.edu',
      fullName: 'Invited Person',
      roleName: 'STUDENT',
      schoolName: 'School A',
    });
    expect(entity.setupToken).toBeUndefined();
    expect(entity.inviteEmailSent).toBe(true);
  });
});
