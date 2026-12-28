import { BadRequestException, PayloadTooLargeException } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthenticatedUser } from '../../auth/types/authenticated-user.js';
import { AVATAR_MAX_FILE_SIZE_BYTES } from '../../storage/utils/avatar-stream.util.js';
import { ProfileService, classifyPortalUserType } from './profile.service.js';

const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

describe('ProfileService (#393)', () => {
  let service: ProfileService;
  let mockPrisma: any;
  let mockSessions: any;
  let mockAudit: any;
  let mockAntivirus: any;
  let mockImageConversion: any;
  let mockStorage: any;

  const actor: AuthenticatedUser = {
    id: 'user-1',
    email: 'staff@school.edu',
    fullName: 'Staff Manager',
    status: 'ACTIVE',
    assignments: [
      {
        role: 'CONTENT_MANAGER',
        roleId: 'r-cm',
        scope: 'school',
        schoolId: 'school-1',
        schoolName: 'School One',
        schoolStatus: 'active',
        groupId: null,
        permissions: ['spaces:read', 'documents:read', 'documents:manage'],
      },
    ],
    roles: ['CONTENT_MANAGER'],
    permissions: ['spaces:read', 'documents:read', 'documents:manage'],
    schoolIds: ['school-1'],
    isPlatformAdmin: false,
    role: 'CONTENT_MANAGER',
    schoolId: 'school-1',
    sessionId: 'sess-1',
  };

  beforeEach(() => {
    mockPrisma = {
      user: {
        findUnique: vi.fn(),
        findUniqueOrThrow: vi.fn(),
        update: vi.fn(),
        groupBy: vi.fn().mockResolvedValue([]),
        count: vi.fn().mockResolvedValue(0),
      },
      school: { groupBy: vi.fn().mockResolvedValue([]), findMany: vi.fn().mockResolvedValue([]) },
      role: { count: vi.fn().mockResolvedValue(6) },
      group: { count: vi.fn().mockResolvedValue(2) },
      space: { count: vi.fn().mockResolvedValue(3), findMany: vi.fn().mockResolvedValue([]) },
      document: { count: vi.fn().mockResolvedValue(9) },
      session: { count: vi.fn().mockResolvedValue(1) },
      $queryRaw: vi.fn().mockResolvedValue([{ id: 'user-1' }]),
      $transaction: vi.fn().mockImplementation((cb: (tx: any) => Promise<any>) => cb(mockPrisma)),
    };
    mockSessions = {
      listActive: vi.fn().mockResolvedValue([]),
    };
    mockAudit = {
      record: vi.fn().mockResolvedValue({}),
    };
    mockAntivirus = {
      scanBuffer: vi.fn().mockResolvedValue({ isInfected: false }),
    };
    mockImageConversion = {
      prepareImageForOcr: vi.fn(),
    };
    mockStorage = {
      save: vi.fn().mockResolvedValue(undefined),
      delete: vi.fn().mockResolvedValue(undefined),
      getMetadata: vi.fn().mockResolvedValue({ size: PNG_BYTES.length, lastModified: new Date() }),
      read: vi.fn(),
    };

    service = new ProfileService(
      mockPrisma,
      mockSessions,
      mockAudit,
      mockAntivirus,
      mockImageConversion,
      mockStorage,
    );
  });

  describe('classifyPortalUserType', () => {
    it('distinguishes platform admin, school admin, and document-management staff cleanly', () => {
      expect(classifyPortalUserType([{ scope: 'platform', permissions: ['*'] }], ['*'])).toBe(
        'platform_admin',
      );
      expect(
        classifyPortalUserType(
          [{ scope: 'school', permissions: ['users:read', 'users:update', 'documents:manage'] }],
          ['users:read', 'users:update', 'documents:manage'],
        ),
      ).toBe('school_admin');
      expect(
        classifyPortalUserType(
          [{ scope: 'school', permissions: ['spaces:read', 'documents:manage'] }],
          ['spaces:read', 'documents:manage'],
        ),
      ).toBe('document_staff');
      expect(
        classifyPortalUserType(
          [{ scope: 'group', permissions: ['documents:read'] }],
          ['documents:read'],
        ),
      ).toBe('other');
    });
  });

  describe('uploadMyAvatar', () => {
    it('stores validated image in the avatars folder, updates avatarKey, and deletes the old file', async () => {
      mockPrisma.user.findUniqueOrThrow.mockResolvedValue({
        id: 'user-1',
        email: 'staff@school.edu',
        avatarKey: 'avatars/user-1/old-photo.jpg',
        assignments: [{ schoolId: 'school-1', role: { scope: 'school' } }],
      });
      mockPrisma.user.update.mockImplementation(async ({ data }: any) => ({
        id: 'user-1',
        email: 'staff@school.edu',
        avatarKey: data.avatarKey,
        updatedAt: new Date('2026-12-27T18:00:00Z'),
      }));

      const res = await service.uploadMyAvatar(actor, {
        fieldname: 'file',
        originalname: 'me.png',
        encoding: '7bit',
        mimetype: 'image/png',
        size: PNG_BYTES.length,
        buffer: PNG_BYTES,
      });

      expect(mockStorage.save).toHaveBeenCalledTimes(1);
      const [savedKey, savedBuf] = mockStorage.save.mock.calls[0];
      expect(savedKey).toMatch(/^avatars\/user-1\/[0-9a-f-]+\.png$/);
      expect(savedBuf).toEqual(PNG_BYTES);

      expect(mockPrisma.user.update).toHaveBeenCalledWith({
        where: { id: 'user-1' },
        data: { avatarKey: savedKey },
      });
      expect(mockStorage.delete).toHaveBeenCalledWith('avatars/user-1/old-photo.jpg');
      expect(mockAudit.record).toHaveBeenCalledTimes(1);
      expect(res.avatarUrl).toMatch(/^\/profile\/avatar\?v=/);
    });

    it('rejects unsupported file types, malware, and oversized images before writing to storage', async () => {
      await expect(
        service.uploadMyAvatar(actor, {
          fieldname: 'file',
          originalname: 'xss.svg',
          encoding: '7bit',
          mimetype: 'image/svg+xml',
          size: 20,
          buffer: Buffer.from('<svg></svg>'),
        }),
      ).rejects.toThrow(BadRequestException);

      await expect(
        service.uploadMyAvatar(actor, {
          fieldname: 'file',
          originalname: 'big.png',
          encoding: '7bit',
          mimetype: 'image/png',
          size: AVATAR_MAX_FILE_SIZE_BYTES + 1,
          buffer: Buffer.alloc(AVATAR_MAX_FILE_SIZE_BYTES + 1),
        }),
      ).rejects.toThrow(PayloadTooLargeException);

      mockAntivirus.scanBuffer.mockResolvedValueOnce({ isInfected: true, virusName: 'Eicar-Test-Signature' });
      await expect(
        service.uploadMyAvatar(actor, {
          fieldname: 'file',
          originalname: 'virus.png',
          encoding: '7bit',
          mimetype: 'image/png',
          size: PNG_BYTES.length,
          buffer: PNG_BYTES,
        }),
      ).rejects.toThrow(BadRequestException);

      expect(mockStorage.save).not.toHaveBeenCalled();
    });

    it('cleans up the saved folder file if the database transaction fails', async () => {
      mockPrisma.user.findUniqueOrThrow.mockRejectedValue(new Error('DB write failure'));

      await expect(
        service.uploadMyAvatar(actor, {
          fieldname: 'file',
          originalname: 'me.png',
          encoding: '7bit',
          mimetype: 'image/png',
          size: PNG_BYTES.length,
          buffer: PNG_BYTES,
        }),
      ).rejects.toThrow('DB write failure');

      expect(mockStorage.save).toHaveBeenCalledTimes(1);
      const [savedKey] = mockStorage.save.mock.calls[0];
      expect(mockStorage.delete).toHaveBeenCalledWith(savedKey);
    });
  });

  describe('updateMyProfile', () => {
    it('skips DB update and audit record when fullName is unchanged', async () => {
      mockPrisma.user.findUniqueOrThrow.mockResolvedValue({
        id: 'user-1',
        email: 'staff@school.edu',
        fullName: 'Staff Manager',
        assignments: [{ schoolId: 'school-1', role: { scope: 'school' } }],
      });
      mockPrisma.user.findUnique.mockResolvedValue({
        id: 'user-1',
        email: 'staff@school.edu',
        fullName: 'Staff Manager',
        authProvider: 'google',
        status: 'ACTIVE',
        passwordHash: null,
        googleSub: 'g-1',
        avatarKey: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        assignments: [
          {
            id: 'a-1',
            roleId: 'r-cm',
            schoolId: 'school-1',
            groupId: null,
            group: null,
            school: { id: 'school-1', name: 'School One', status: 'active', domains: [] },
            role: {
              name: 'CONTENT_MANAGER',
              scope: 'school',
              rolePermissions: [{ permission: { code: 'documents:manage' } }],
            },
          },
        ],
        groupMemberships: [],
      });

      mockPrisma.space.findMany.mockResolvedValue([
        {
          id: 'space-1',
          name: 'Academic Handbook',
          language: 'en',
          schoolId: 'school-1',
          school: { name: 'School One' },
          _count: { documents: 4 },
        },
      ]);

      const profile = await service.updateMyProfile(actor, { fullName: '  Staff Manager  ' });
      expect(mockPrisma.user.update).not.toHaveBeenCalled();
      expect(mockAudit.record).not.toHaveBeenCalled();
      expect(profile.portalUserType).toBe('document_staff');
      expect(profile.documentManagerSummary?.multiSchool).toBe(false);
      expect(profile.documentManagerSummary?.managedSpaces).toEqual([
        {
          spaceId: 'space-1',
          spaceName: 'Academic Handbook',
          language: 'en',
          schoolId: 'school-1',
          schoolName: 'School One',
          documentsCount: 4,
        },
      ]);
    });
  });
});
