import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Readable } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthenticatedUser } from '../../auth/types/authenticated-user.js';
import type { PrismaService } from '../../database/prisma.service.js';
import type { StorageService } from '../../storage/storage.service.js';
import type { UploadedFile } from '../interfaces/index.js';
import { RangeNotSatisfiableException } from '../utils/http-range.util.js';
import { DocumentsService } from './documents.service.js';
import type { FileValidationService } from './file-validation.service.js';
import type { ImageConversionService } from './image-conversion.service.js';
import type { ProcessingQueueService } from './processing-queue.service.js';
import type { AuditService } from '../../audit/services/audit.service.js';
import type { DocumentOutboxDispatcher, DocumentOutboxService } from '../outbox/index.js';

describe('DocumentsService', () => {
  let service: DocumentsService;
  let mockPrisma: any;
  let mockFileValidationService: any;
  let mockStorageService: any;
  let mockProcessingQueueService: any;
  let mockImageConversionService: any;
  let mockAudit: any;
  let mockOutbox: any;
  let mockOutboxDispatcher: any;

  const platformAdmin: AuthenticatedUser = {
    id: 'user-platform-admin',
    email: 'admin@orvia.internal',
    fullName: 'Platform Admin',
    status: 'ACTIVE',
    assignments: [
      {
        role: 'platform_admin',
        scope: 'platform',
        schoolId: '',
        groupId: null,
        permissions: ['documents:create', 'documents:read', 'documents:update', 'documents:delete', '*'],
      },
    ],
    permissions: ['documents:create', 'documents:read', 'documents:update', 'documents:delete', '*'],
    schoolIds: [],
    isPlatformAdmin: true,
    role: 'platform_admin',
    schoolId: null,
    sessionId: 'session-1',
  };

  const schoolAdmin: AuthenticatedUser = {
    id: 'user-school-admin',
    email: 'schooladmin@school1.edu',
    fullName: 'School Admin',
    status: 'ACTIVE',
    assignments: [
      {
        role: 'school_admin',
        scope: 'school',
        schoolId: 'school-1',
        groupId: null,
        permissions: ['documents:manage', 'documents:read', 'spaces:read', 'spaces:create'],
      },
    ],
    permissions: ['documents:manage', 'documents:read', 'spaces:read', 'spaces:create'],
    schoolIds: ['school-1'],
    isPlatformAdmin: false,
    role: 'school_admin',
    schoolId: 'school-1',
    sessionId: 'session-2',
  };

  const studentUser: AuthenticatedUser = {
    id: 'user-student-1',
    email: 'student@school1.edu',
    fullName: 'Student Alice',
    status: 'ACTIVE',
    assignments: [
      {
        role: 'student',
        scope: 'school',
        schoolId: 'school-1',
        groupId: 'group-class-a',
        permissions: [],
      },
    ],
    permissions: [],
    schoolIds: ['school-1'],
    isPlatformAdmin: false,
    role: 'student',
    schoolId: 'school-1',
    sessionId: 'session-3',
  };

  const staffUser: AuthenticatedUser = {
    id: 'user-staff-1',
    email: 'staff@school1.edu',
    fullName: 'Staff Bob',
    status: 'ACTIVE',
    assignments: [
      {
        role: 'staff',
        scope: 'school',
        schoolId: 'school-1',
        groupId: null,
        permissions: [],
      },
    ],
    permissions: [],
    schoolIds: ['school-1'],
    isPlatformAdmin: false,
    role: 'staff',
    schoolId: 'school-1',
    sessionId: 'session-4',
  };

  const otherSchoolUser: AuthenticatedUser = {
    id: 'user-other-school',
    email: 'user@school2.edu',
    fullName: 'Other School User',
    status: 'ACTIVE',
    assignments: [
      {
        role: 'student',
        scope: 'school',
        schoolId: 'school-2',
        groupId: null,
        permissions: [],
      },
    ],
    permissions: [],
    schoolIds: ['school-2'],
    isPlatformAdmin: false,
    role: 'student',
    schoolId: 'school-2',
    sessionId: 'session-5',
  };

  beforeEach(() => {
    mockPrisma = {
      space: {
        findUnique: vi.fn(),
        findMany: vi.fn(),
        findFirst: vi.fn(),
        create: vi.fn(),
        update: vi.fn(),
        updateMany: vi.fn(),
        count: vi.fn(),
      },
      school: {
        findUnique: vi.fn().mockResolvedValue({ id: 'school-1' }),
      },
      document: {
        findUnique: vi.fn(),
        findFirst: vi.fn(),
        findMany: vi.fn(),
        create: vi.fn().mockImplementation(async ({ data }: any) => ({
          ...data,
          createdAt: new Date(),
          updatedAt: new Date(),
          deletedAt: null,
        })),
        update: vi.fn(),
        count: vi.fn(),
      },
      documentVersion: {
        findFirst: vi.fn(),
        findMany: vi.fn(),
        count: vi.fn(),
        create: vi.fn().mockImplementation(async ({ data }: any) => ({
          ...data,
          createdAt: new Date(),
          updatedAt: new Date(),
        })),
      },
      documentAccess: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      auditEvent: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      user: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      messageReference: {
        findFirst: vi.fn(),
      },
      processingJob: {
        create: vi.fn().mockImplementation(async ({ data }: any) => ({
          ...data,
          createdAt: new Date(),
          updatedAt: new Date(),
        })),
      },
      $queryRaw: vi.fn().mockResolvedValue([{ id: 'space-1', deletedAt: null }]),
      $transaction: vi.fn().mockImplementation(async (cb) => cb(mockPrisma)),
    };

    mockFileValidationService = {
      validateFile: vi.fn(),
    };

    mockStorageService = {
      save: vi.fn().mockResolvedValue({ key: 'test', size: 100 }),
      delete: vi.fn().mockResolvedValue(true),
      read: vi.fn().mockImplementation(async () => Readable.from([Buffer.from('streamed file content bytes')])),
      getMetadata: vi.fn().mockResolvedValue({ size: 1000, lastModified: new Date('2026-11-10T12:00:00Z') }),
      exists: vi.fn().mockResolvedValue(true),
    };

    mockProcessingQueueService = {
      enqueueJob: vi.fn(),
    };

    mockImageConversionService = {
      prepareImageForOcr: vi.fn().mockImplementation(async (buf, mime) => {
        if (mime === 'image/heic' || mime === 'image/heif') {
          return {
            buffer: Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
            mimeType: 'image/jpeg',
            extension: 'jpg',
            wasConverted: true,
          };
        }
        return {
          buffer: buf,
          mimeType: mime,
          extension: mime === 'image/png' ? 'png' : 'jpg',
          wasConverted: false,
        };
      }),
    };

    mockAudit = {
      record: vi.fn().mockResolvedValue({}),
    };

    mockOutbox = {
      loadDocumentLifecycleContext: vi.fn().mockResolvedValue({
        version: {
          id: 'ver-1',
          versionNo: 1,
          storageKey: 'spaces/space-1/documents/doc-1/v1.pdf',
          mimeType: 'application/pdf',
          checksum: 'a'.repeat(64),
        },
        accessRules: [],
      }),
      recordLifecycleEvent: vi.fn().mockResolvedValue({ id: 'outbox-1' }),
      recordSpaceDeletedEvents: vi.fn().mockResolvedValue([]),
    };

    mockOutboxDispatcher = {
      notifyPendingEvents: vi.fn().mockResolvedValue({
        claimed: 0,
        processed: 0,
        retried: 0,
        deadLettered: 0,
        deferredForOrder: 0,
      }),
    };

    service = new DocumentsService(
      mockPrisma as unknown as PrismaService,
      mockFileValidationService as unknown as FileValidationService,
      mockStorageService as unknown as StorageService,
      mockProcessingQueueService as unknown as ProcessingQueueService,
      mockImageConversionService as unknown as ImageConversionService,
      mockAudit as unknown as AuditService,
      mockOutbox as unknown as DocumentOutboxService,
      mockOutboxDispatcher as unknown as DocumentOutboxDispatcher,
    );
  });

  describe('validateUploadedFile', () => {
    it('throws NotFoundException when space does not exist', async () => {
      mockPrisma.space.findFirst.mockResolvedValueOnce(null);

      const mockFile = {
        buffer: Buffer.from('%PDF-1.4\nTest PDF'),
        originalname: 'test.pdf',
        mimetype: 'application/pdf',
      } as UploadedFile;

      await expect(
        service.validateUploadedFile('non-existent-space', mockFile, platformAdmin),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws ForbiddenException if user lacks documents:create permission in space school', async () => {
      mockPrisma.space.findFirst.mockResolvedValueOnce({
        id: 'space-school-2',
        schoolId: 'school-2', // Different school from schoolAdmin's school-1
      });

      const mockFile = {
        buffer: Buffer.from('%PDF-1.4\nTest PDF'),
        originalname: 'test.pdf',
        mimetype: 'application/pdf',
      } as UploadedFile;

      await expect(
        service.validateUploadedFile('space-school-2', mockFile, schoolAdmin),
      ).rejects.toThrow(ForbiddenException);
    });

    it('throws BadRequestException if no file or empty buffer provided', async () => {
      mockPrisma.space.findFirst.mockResolvedValueOnce({
        id: 'space-1',
        schoolId: 'school-1',
      });

      await expect(
        service.validateUploadedFile('space-1', null as unknown as Express.Multer.File, schoolAdmin),
      ).rejects.toThrow(BadRequestException);
    });

    it('successfully validates an uploaded file and returns ValidatedFileEntity', async () => {
      mockPrisma.space.findFirst.mockResolvedValueOnce({
        id: 'space-1',
        schoolId: 'school-1',
      });

      mockFileValidationService.validateFile.mockResolvedValueOnce({
        checksum: '1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef',
        mimeType: 'application/pdf',
        extension: 'pdf',
        size: 1024,
      });

      const mockFile = {
        buffer: Buffer.from('%PDF-1.4\nTest content'),
        originalname: 'syllabus.pdf',
        mimetype: 'application/pdf',
      } as UploadedFile;

      const result = await service.validateUploadedFile('space-1', mockFile, schoolAdmin);

      expect(result.valid).toBe(true);
      expect(result.checksum).toBe('1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef');
      expect(result.mimeType).toBe('application/pdf');
      expect(result.extension).toBe('pdf');
      expect(result.size).toBe(1024);

      expect(mockFileValidationService.validateFile).toHaveBeenCalledWith({
        buffer: mockFile.buffer,
        originalName: 'syllabus.pdf',
        declaredMimeType: 'application/pdf',
        spaceId: 'space-1',
      });
    });
  });

  describe('findDocumentById', () => {
    it('throws NotFoundException if document does not exist', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce(null);

      await expect(service.findDocumentById('doc-unknown', platformAdmin)).rejects.toThrow(
        NotFoundException,
      );
    });

    it('returns document if user has school access', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce({
        id: 'doc-1',
        title: 'Notes',
        author: 'Prof',
        tags: 'math',
        space: { schoolId: 'school-1' },
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      const doc = await service.findDocumentById('doc-1', schoolAdmin);
      expect(doc.id).toBe('doc-1');
      expect(doc.title).toBe('Notes');
      expect(mockPrisma.document.findFirst).toHaveBeenCalledTimes(1);
      expect(doc.currentVersion).toBeNull();
    });

    it('returns the current version, like the list (#111)', async () => {
      const now = new Date();
      mockPrisma.document.findFirst.mockResolvedValueOnce({
        id: 'doc-1', title: 'Notes', author: '', tags: '', space: { schoolId: 'school-1' }, currentVersionId: 'v2', createdAt: now, updatedAt: now,
      });
      mockPrisma.documentVersion.findUnique = vi.fn().mockResolvedValueOnce({
        id: 'v2', documentId: 'doc-1', versionNo: 2, storageKey: 'k', mimeType: 'application/pdf', checksum: 'c', status: 'indexing', pageCount: 1, createdAt: now, updatedAt: now,
      });
      const doc = await service.findDocumentById('doc-1', schoolAdmin);
      expect(mockPrisma.documentVersion.findUnique).toHaveBeenCalledWith({ where: { id: 'v2' } });
      expect(doc.currentVersion).toMatchObject({ id: 'v2', versionNo: 2, status: 'indexing' });
    });

    it('gives a reader the latest available version instead, without the failure reason (#112)', async () => {
      const now = new Date();
      mockPrisma.document.findFirst.mockResolvedValueOnce({
        id: 'doc-1', title: 'Notes', author: '', tags: '', space: { schoolId: 'school-1' }, currentVersionId: 'v2', createdAt: now, updatedAt: now,
      });
      mockPrisma.document.findFirst.mockResolvedValueOnce({ id: 'doc-1' }); // published to the reader
      mockPrisma.documentVersion.findFirst.mockResolvedValueOnce({
        id: 'v1', documentId: 'doc-1', versionNo: 1, storageKey: 'k', mimeType: 'application/pdf', checksum: 'c', status: 'available', statusError: null, pageCount: 1, createdAt: now, updatedAt: now,
      });
      const reader = { ...studentUser, assignments: [{ ...studentUser.assignments[0], permissions: ['documents:read'] }] };
      const doc = await service.findDocumentById('doc-1', reader);
      expect(mockPrisma.documentVersion.findFirst).toHaveBeenCalledWith({
        where: { documentId: 'doc-1', status: 'available' },
        orderBy: { versionNo: 'desc' },
      });
      const sent = JSON.parse(JSON.stringify(doc));
      expect(sent.currentVersion).toMatchObject({ id: 'v1', status: 'available' });
      expect(sent.currentVersion).not.toHaveProperty('statusError');
      expect(sent).not.toHaveProperty('space');
      expect(sent).not.toHaveProperty('accessSummary');
    });

    it('includes accessSummary for a manager without leaking it to a reader (#277)', async () => {
      const now = new Date();
      mockPrisma.document.findFirst.mockResolvedValueOnce({
        id: 'doc-1',
        title: 'Notes',
        author: '',
        tags: '',
        space: { schoolId: 'school-1' },
        currentVersionId: 'v1',
        access: [
          {
            targetType: 'class',
            schoolId: 'school-1',
            school: { name: 'School 1' },
            role: null,
            group: { name: '6e A', deletedAt: null },
            user: null,
          },
        ],
        versions: [],
        createdAt: now,
        updatedAt: now,
      });
      mockPrisma.documentVersion.findUnique = vi.fn().mockResolvedValueOnce({
        id: 'v1', documentId: 'doc-1', versionNo: 1, storageKey: 'k', mimeType: 'application/pdf', checksum: 'c', status: 'ocr', pageCount: 1, createdAt: now, updatedAt: now,
      });

      const doc = await service.findDocumentById('doc-1', schoolAdmin);
      expect(doc.accessSummary).toEqual({
        readable: false,
        targets: [{ type: 'class', name: '6e A' }],
      });
    });

    describe('for a reader who does not manage documents (#109)', () => {
      const reader = {
        ...studentUser,
        assignments: [{ ...studentUser.assignments[0], permissions: ['documents:read'] }],
      };
      const notes = {
        id: 'doc-1',
        title: 'Notes',
        author: 'Prof',
        tags: 'math',
        deletedAt: null,
        space: { schoolId: 'school-1' },
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      it('returns a document published to them', async () => {
        mockPrisma.document.findFirst.mockResolvedValueOnce(notes);
        mockPrisma.document.findFirst.mockResolvedValueOnce({ id: 'doc-1' });
        expect((await service.findDocumentById('doc-1', reader)).id).toBe('doc-1');
      });

      it('answers 403 for a document not published to them', async () => {
        mockPrisma.document.findFirst.mockResolvedValueOnce(notes);
        mockPrisma.document.findFirst.mockResolvedValueOnce(null);
        await expect(service.findDocumentById('doc-1', reader)).rejects.toThrow(
          /This document is not published to your school, role, class, group or account/,
        );
      });

      it('answers 403 for a document of another school, before checking the rules', async () => {
        mockPrisma.document.findFirst.mockResolvedValueOnce({ ...notes, space: { schoolId: 'school-2' } });
        await expect(service.findDocumentById('doc-1', reader)).rejects.toThrow(ForbiddenException);
        expect(mockPrisma.document.findFirst).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('findSpaceById (#89)', () => {
    it('throws NotFoundException if space does not exist', async () => {
      mockPrisma.space.findFirst.mockResolvedValueOnce(null);

      await expect(service.findSpaceById('space-missing', platformAdmin)).rejects.toThrow(
        NotFoundException,
      );
    });

    it('returns space when school admin has access to the space school', async () => {
      mockPrisma.space.findFirst.mockResolvedValueOnce({
        id: 'space-1',
        schoolId: 'school-1',
        name: 'Computer Science',
        privacy: 'public',
        description: 'CS Docs',
        createdAt: new Date(),
        updatedAt: new Date(),
        school: { id: 'school-1', name: 'Engineering College' },
      });

      const space = await service.findSpaceById('space-1', schoolAdmin);
      expect(space.id).toBe('space-1');
      expect(space.name).toBe('Computer Science');
      expect(space.schoolId).toBe('school-1');
    });

    it('returns space for platform admin regardless of school', async () => {
      mockPrisma.space.findFirst.mockResolvedValueOnce({
        id: 'space-2',
        schoolId: 'school-other',
        name: 'Biology',
        privacy: 'public',
        description: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        school: { id: 'school-other', name: 'Medical School' },
      });

      const space = await service.findSpaceById('space-2', platformAdmin);
      expect(space.id).toBe('space-2');
      expect(space.schoolId).toBe('school-other');
    });

    it('returns the stored language and privacy, not the defaults (#97)', async () => {
      mockPrisma.space.findFirst.mockResolvedValueOnce({
        id: 'space-3',
        schoolId: 'school-1',
        name: 'Droit',
        description: null,
        language: 'fr',
        privacy: 'restricted',
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      const space = await service.findSpaceById('space-3', schoolAdmin);
      expect(space.language).toBe('fr');
      expect(space.privacy).toBe('restricted');
    });

    it('returns 404, not 403, for a space the caller may not see, and asks the database for visible spaces only (#99)', async () => {
      mockPrisma.space.findFirst.mockResolvedValueOnce(null);

      await expect(service.findSpaceById('space-other', schoolAdmin)).rejects.toThrow(NotFoundException);
      expect(mockPrisma.space.findFirst).toHaveBeenCalledWith({
        where: {
          AND: [
            { id: 'space-other' },
            { deletedAt: null, AND: [{ OR: [{ schoolId: { in: ['school-1'] } }] }] },
          ],
        },
      });
    });
  });

  describe('createSpace (#97)', () => {
    const row = (data: Record<string, unknown>) => ({ ...data, createdAt: new Date(), updatedAt: new Date() });

    beforeEach(() => {
      mockPrisma.space.findFirst.mockResolvedValue(null);
      mockPrisma.space.create.mockImplementation(async ({ data }: any) => row(data));
    });

    it('creates the space in the given school with the defaults en / public', async () => {
      const space = await service.createSpace({ schoolId: 'school-1', name: 'Mathematics' }, schoolAdmin);

      expect(mockPrisma.space.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          schoolId: 'school-1',
          name: 'Mathematics',
          description: null,
          language: 'en',
          privacy: 'public',
        }),
      });
      expect(space).toMatchObject({ schoolId: 'school-1', name: 'Mathematics', language: 'en', privacy: 'public' });
    });

    it('stores the given description, language and privacy', async () => {
      const space = await service.createSpace(
        { schoolId: 'school-1', name: 'Droit', description: 'Cours de droit', language: 'fr', privacy: 'restricted' },
        schoolAdmin,
      );
      expect(space).toMatchObject({ description: 'Cours de droit', language: 'fr', privacy: 'restricted' });
    });

    it('records space_created with the school, name, language and privacy', async () => {
      const context = { ip: '10.0.0.1', deviceId: null, userAgent: null };
      const space = await service.createSpace({ schoolId: 'school-1', name: 'Droit', language: 'fr' }, schoolAdmin, context);

      expect(mockAudit.record).toHaveBeenCalledTimes(1);
      expect(mockAudit.record).toHaveBeenCalledWith(
        {
          category: 'documents',
          action: 'space_created',
          actor: { userId: schoolAdmin.id, role: 'school_admin', schoolId: 'school-1' },
          entity: { type: 'space', id: space.id },
          details: { schoolId: 'school-1', name: 'Droit', language: 'fr', privacy: 'public' },
          context,
        },
        expect.anything(),
      );
    });

    it('records nothing when the creation is refused', async () => {
      mockPrisma.space.findFirst.mockResolvedValueOnce({ id: 'space-existing' });
      await expect(service.createSpace({ schoolId: 'school-1', name: 'Droit' }, schoolAdmin)).rejects.toBeInstanceOf(
        ConflictException,
      );
      await expect(service.createSpace({ schoolId: 'school-2', name: 'Droit' }, schoolAdmin)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(mockAudit.record).not.toHaveBeenCalled();
    });

    it('lets a platform admin create a space in any school', async () => {
      mockPrisma.school.findUnique.mockResolvedValueOnce({ id: 'school-9' });
      const space = await service.createSpace({ schoolId: 'school-9', name: 'Physics' }, platformAdmin);
      expect(space.schoolId).toBe('school-9');
    });

    it('rejects another school with 403 before looking the school up', async () => {
      await expect(service.createSpace({ schoolId: 'school-2', name: 'Physics' }, schoolAdmin)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(mockPrisma.school.findUnique).not.toHaveBeenCalled();
      expect(mockPrisma.space.create).not.toHaveBeenCalled();
    });

    it.each([
      ['staff', staffUser],
      ['student', studentUser],
    ])('rejects a %s without space rights with 403', async (_label, actor) => {
      await expect(service.createSpace({ schoolId: 'school-1', name: 'Physics' }, actor)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(mockPrisma.space.create).not.toHaveBeenCalled();
    });

    it('returns 404 for an unknown school and never creates one', async () => {
      mockPrisma.school.findUnique.mockResolvedValueOnce(null);
      await expect(service.createSpace({ schoolId: 'school-404', name: 'Physics' }, platformAdmin)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(mockPrisma.space.create).not.toHaveBeenCalled();
    });

    it('returns 409 when the school already has a space with this name', async () => {
      mockPrisma.space.findFirst.mockResolvedValueOnce({ id: 'space-existing' });
      await expect(service.createSpace({ schoolId: 'school-1', name: 'Mathematics' }, schoolAdmin)).rejects.toThrow(
        new ConflictException("A space named 'Mathematics' already exists in this school"),
      );
      expect(mockPrisma.space.findFirst).toHaveBeenCalledWith({
        where: { deletedAt: null, schoolId: 'school-1', name: 'Mathematics' },
        select: { id: true },
      });
      expect(mockPrisma.space.create).not.toHaveBeenCalled();
    });

    it('maps the unique index violation (P2002) of a simultaneous request to the same 409', async () => {
      mockPrisma.space.create.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' }),
      );
      await expect(service.createSpace({ schoolId: 'school-1', name: 'Mathematics' }, schoolAdmin)).rejects.toThrow(
        new ConflictException("A space named 'Mathematics' already exists in this school"),
      );
    });

    it('rethrows other database errors unchanged', async () => {
      const failure = new Error('connection lost');
      mockPrisma.space.create.mockRejectedValueOnce(failure);
      await expect(service.createSpace({ schoolId: 'school-1', name: 'Mathematics' }, schoolAdmin)).rejects.toBe(failure);
    });
  });

  describe('updateSpace (#97)', () => {
    const stored = {
      id: 'space-1',
      schoolId: 'school-1',
      name: 'Mathematics',
      description: 'Algebra and analysis',
      language: 'en',
      privacy: 'public',
      createdAt: new Date('2026-11-01T00:00:00Z'),
      updatedAt: new Date('2026-11-01T00:00:00Z'),
    };
    const updater: AuthenticatedUser = {
      ...schoolAdmin,
      permissions: ['spaces:read', 'spaces:update'],
      assignments: [{ ...schoolAdmin.assignments[0], permissions: ['spaces:read', 'spaces:update'] }],
    };
    const context = { ip: '10.0.0.1', deviceId: null, userAgent: null };

    beforeEach(() => {
      // findFirst serves both the lookup by id and the name-conflict check (the only call filtering on `name`).
      mockPrisma.space.findFirst.mockImplementation(async ({ where }: any) =>
        where.name ? null : stored,
      );
      mockPrisma.space.update.mockImplementation(async ({ data }: any) => ({ ...stored, ...data }));
    });

    it('updates the given fields only and returns the new values', async () => {
      const space = await service.updateSpace('space-1', { name: 'Maths', language: 'fr' }, updater, context);

      expect(mockPrisma.space.update).toHaveBeenCalledWith({
        where: { id: 'space-1' },
        data: { name: 'Maths', language: 'fr' },
      });
      expect(space).toMatchObject({
        id: 'space-1',
        schoolId: 'school-1',
        name: 'Maths',
        description: 'Algebra and analysis',
        language: 'fr',
        privacy: 'public',
      });
    });

    it('records space_updated with the previous and new value of each changed field', async () => {
      await service.updateSpace('space-1', { name: 'Maths', privacy: 'private', language: 'en' }, updater, context);

      expect(mockAudit.record).toHaveBeenCalledTimes(1);
      expect(mockAudit.record).toHaveBeenCalledWith(
        {
          category: 'documents',
          action: 'space_updated',
          actor: { userId: updater.id, role: 'school_admin', schoolId: 'school-1' },
          entity: { type: 'space', id: 'space-1' },
          details: {
            schoolId: 'school-1',
            changes: {
              name: { from: 'Mathematics', to: 'Maths' },
              privacy: { from: 'public', to: 'private' },
            },
          },
          context,
        },
        expect.anything(),
      );
    });

    it('rejects creating a space in a deactivated school with 400', async () => {
      mockPrisma.school.findUnique.mockResolvedValueOnce({ id: 'school-off', status: 'deactivated' });
      await expect(service.createSpace({ schoolId: 'school-off', name: 'Maths' }, platformAdmin)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('rejects updating a space of a deactivated school with 400', async () => {
      mockPrisma.space.findFirst.mockResolvedValueOnce({ ...stored, school: { status: 'deactivated' } });
      await expect(service.updateSpace('space-1', { name: 'Maths' }, platformAdmin)).rejects.toThrow(
        BadRequestException,
      );
      expect(mockPrisma.space.update).not.toHaveBeenCalled();
    });

    it.each([null, ''])('clears the description with %j', async (description) => {
      const space = await service.updateSpace('space-1', { description }, updater);
      expect(mockPrisma.space.update).toHaveBeenCalledWith({ where: { id: 'space-1' }, data: { description: null } });
      expect(space.description).toBe('');
    });

    it('writes nothing and records nothing when no value changes', async () => {
      const space = await service.updateSpace('space-1', { name: 'Mathematics', privacy: 'public' }, updater);

      expect(space.name).toBe('Mathematics');
      expect(mockPrisma.space.update).not.toHaveBeenCalled();
      expect(mockAudit.record).not.toHaveBeenCalled();
    });

    it('rejects an empty body with 400', async () => {
      await expect(service.updateSpace('space-1', {}, updater)).rejects.toBeInstanceOf(BadRequestException);
      expect(mockPrisma.space.update).not.toHaveBeenCalled();
    });

    it('returns 404 for an unknown space', async () => {
      mockPrisma.space.findFirst.mockResolvedValueOnce(null);
      await expect(service.updateSpace('space-404', { name: 'Maths' }, platformAdmin)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('lets a platform admin update a space of any school', async () => {
      mockPrisma.space.findFirst.mockResolvedValueOnce({ ...stored, schoolId: 'school-9' });
      await service.updateSpace('space-1', { name: 'Maths' }, platformAdmin);
      expect(mockPrisma.space.update).toHaveBeenCalled();
    });

    it('lets a holder of documents:manage update a space of their school', async () => {
      const manager: AuthenticatedUser = {
        ...staffUser,
        permissions: ['documents:manage'],
        assignments: [{ ...staffUser.assignments[0], permissions: ['documents:manage'] }],
      };
      await service.updateSpace('space-1', { name: 'Maths' }, manager);
      expect(mockPrisma.space.update).toHaveBeenCalled();
    });

    it.each([
      ['a space of another school', updater, 'school-2'],
      ['a staff member without space rights', staffUser, 'school-1'],
      ['a student', studentUser, 'school-1'],
      ['a holder of spaces:create only', { ...schoolAdmin, permissions: ['spaces:create'], assignments: [{ ...schoolAdmin.assignments[0], permissions: ['spaces:create'] }] }, 'school-1'],
    ])('rejects %s with 403', async (_label, actor, schoolId) => {
      mockPrisma.space.findFirst.mockResolvedValueOnce({ ...stored, schoolId });
      await expect(service.updateSpace('space-1', { name: 'Maths' }, actor)).rejects.toBeInstanceOf(ForbiddenException);
      expect(mockPrisma.space.update).not.toHaveBeenCalled();
      expect(mockAudit.record).not.toHaveBeenCalled();
    });

    it('returns 409 when another space of the school already has the new name', async () => {
      // First call: the lookup of the space; second call: the name-conflict check.
      mockPrisma.space.findFirst.mockResolvedValueOnce(stored).mockResolvedValueOnce({ id: 'space-2' });
      await expect(service.updateSpace('space-1', { name: 'Physics' }, updater)).rejects.toThrow(
        new ConflictException("A space named 'Physics' already exists in this school"),
      );
      expect(mockPrisma.space.findFirst).toHaveBeenCalledWith({
        where: { deletedAt: null, schoolId: 'school-1', name: 'Physics', id: { not: 'space-1' } },
        select: { id: true },
      });
      expect(mockPrisma.space.update).not.toHaveBeenCalled();
    });

    it('does not look for a name conflict when the name is unchanged', async () => {
      await service.updateSpace('space-1', { privacy: 'restricted' }, updater);
      for (const [args] of mockPrisma.space.findFirst.mock.calls) expect(args.where).not.toHaveProperty('name');
    });

    it('maps the unique index violation (P2002) to the same 409 and records nothing', async () => {
      mockPrisma.space.update.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' }),
      );
      await expect(service.updateSpace('space-1', { name: 'Physics' }, updater)).rejects.toThrow(
        new ConflictException("A space named 'Physics' already exists in this school"),
      );
      expect(mockAudit.record).not.toHaveBeenCalled();
    });
  });

  describe('deleted spaces are excluded from every query (#98)', () => {
    const activeSpace = { deletedAt: null };
    const activeDocument = { deletedAt: null, space: activeSpace };
    const file = { buffer: Buffer.from('x'), originalname: 'a.pdf', mimetype: 'application/pdf', size: 1 } as UploadedFile;

    it('lists only active spaces', async () => {
      mockPrisma.space.count.mockResolvedValueOnce(0);
      mockPrisma.space.findMany.mockResolvedValueOnce([]);
      await service.findAllSpaces(platformAdmin);
      expect(mockPrisma.space.findMany.mock.calls[0][0].where).toMatchObject(activeSpace);
      expect(mockPrisma.space.count.mock.calls[0][0].where).toMatchObject(activeSpace);
    });

    it('lists only documents of active spaces, also when scoped to a school', async () => {
      mockPrisma.document.count.mockResolvedValue(0);
      mockPrisma.document.findMany.mockResolvedValue([]);
      await service.findAllDocuments(platformAdmin);
      expect(mockPrisma.document.findMany.mock.calls[0][0].where).toEqual({ AND: [activeDocument] });
      await service.findAllDocuments(schoolAdmin);
      expect(mockPrisma.document.findMany.mock.calls[1][0].where.AND).toContainEqual({
        space: { deletedAt: null, schoolId: { in: ['school-1'] } },
      });
    });

    it('returns 404 for a deleted space on get, and looks it up with the filter', async () => {
      mockPrisma.space.findFirst.mockResolvedValueOnce(null);
      await expect(service.findSpaceById('space-1', platformAdmin)).rejects.toBeInstanceOf(NotFoundException);
      expect(mockPrisma.space.findFirst).toHaveBeenCalledWith({
        where: { AND: [{ id: 'space-1' }, { deletedAt: null }] },
      });
    });

    it('returns 404 for a deleted space on update', async () => {
      mockPrisma.space.findFirst.mockResolvedValueOnce(null);
      await expect(service.updateSpace('space-1', { name: 'X' }, platformAdmin)).rejects.toBeInstanceOf(NotFoundException);
      expect(mockPrisma.space.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'space-1', deletedAt: null } }),
      );
    });

    it.each([
      ['createDocument', () => service.createDocument({ spaceId: 'space-1', title: 'T' } as any, platformAdmin)],
      ['validateUploadedFile', () => service.validateUploadedFile('space-1', file, platformAdmin)],
      ['uploadPdf', () => service.uploadPdf('space-1', file, {} as any, platformAdmin)],
      ['uploadImage', () => service.uploadImage('space-1', file, {} as any, platformAdmin)],
    ])('%s returns 404 for a deleted space', async (_name, call) => {
      mockPrisma.space.findFirst.mockResolvedValueOnce(null);
      await expect(call()).rejects.toBeInstanceOf(NotFoundException);
      expect(mockPrisma.space.findFirst.mock.calls[0][0].where).toEqual({ id: 'space-1', deletedAt: null });
    });

    it.each([
      ['findDocumentById', () => service.findDocumentById('doc-1', platformAdmin)],
      ['updateDocument', () => service.updateDocument('doc-1', { title: 'T' }, platformAdmin)],
      ['deleteDocument', () => service.deleteDocument('doc-1', platformAdmin)],
      ['listDocumentVersions', () => service.listDocumentVersions('doc-1', platformAdmin)],
      ['replaceDocumentVersion', () => service.replaceDocumentVersion('doc-1', file, platformAdmin)],
      ['getDocumentVersionStream', () => service.getDocumentVersionStream({ documentId: 'doc-1', actor: platformAdmin })],
    ])('%s returns 404 for a document of a deleted space', async (_name, call) => {
      mockPrisma.document.findFirst.mockResolvedValueOnce(null);
      await expect(call()).rejects.toBeInstanceOf(NotFoundException);
      expect(mockPrisma.document.findFirst.mock.calls[0][0].where).toEqual({ id: 'doc-1', ...activeDocument });
    });
  });

  describe('deleteSpace (#98)', () => {
    const stored = { id: 'space-1', schoolId: 'school-1', name: 'Mathematics' };
    const deleter: AuthenticatedUser = {
      ...schoolAdmin,
      permissions: ['spaces:read', 'spaces:delete'],
      assignments: [{ ...schoolAdmin.assignments[0], permissions: ['spaces:read', 'spaces:delete'] }],
    };
    const context = { ip: '10.0.0.1', deviceId: null, userAgent: null };

    beforeEach(() => {
      mockPrisma.space.findFirst.mockResolvedValue(stored);
      mockPrisma.space.updateMany.mockResolvedValue({ count: 1 });
      mockPrisma.document.count.mockResolvedValue(3);
    });

    it('looks the space up with the active filter and soft-deletes it, renaming the row', async () => {
      await service.deleteSpace('space-1', deleter, context);

      expect(mockPrisma.space.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'space-1', deletedAt: null } }),
      );
      const call = mockPrisma.space.updateMany.mock.calls[0][0];
      expect(call.where).toEqual({ id: 'space-1', deletedAt: null });
      expect(call.data.deletedAt).toBeInstanceOf(Date);
      expect(call.data.name).toBe(`Mathematics [deleted ${call.data.deletedAt.toISOString()}]`);
    });

    it('never modifies the documents of the space', async () => {
      await service.deleteSpace('space-1', deleter, context);
      expect(mockPrisma.document.update).not.toHaveBeenCalled();
      expect(mockPrisma.document.count).toHaveBeenCalledWith({ where: { spaceId: 'space-1', deletedAt: null } });
    });

    it('keeps the renamed value inside the column size for a very long name', async () => {
      mockPrisma.space.findFirst.mockResolvedValueOnce({ ...stored, name: 'é'.repeat(191) });
      await service.deleteSpace('space-1', deleter);
      const { name } = mockPrisma.space.updateMany.mock.calls[0][0].data;
      expect(Array.from(name).length).toBeLessThanOrEqual(191);
      expect(name).toMatch(/ \[deleted .+\]$/);
    });

    it('records space_deleted with the original name and the number of hidden documents', async () => {
      await service.deleteSpace('space-1', deleter, context);

      expect(mockAudit.record).toHaveBeenCalledTimes(1);
      expect(mockAudit.record).toHaveBeenCalledWith(
        {
          category: 'documents',
          action: 'space_deleted',
          actor: { userId: deleter.id, role: 'school_admin', schoolId: 'school-1' },
          entity: { type: 'space', id: 'space-1' },
          details: { schoolId: 'school-1', name: 'Mathematics', documentsCount: 3 },
          context,
        },
        expect.anything(),
      );
    });

    it('rejects deleting a space of a deactivated school with 400', async () => {
      mockPrisma.space.findFirst.mockResolvedValueOnce({ ...stored, school: { status: 'deactivated' } });
      await expect(service.deleteSpace('space-1', platformAdmin)).rejects.toThrow(BadRequestException);
      expect(mockPrisma.space.updateMany).not.toHaveBeenCalled();
    });

    it('returns 404 for an unknown or already deleted space', async () => {
      mockPrisma.space.findFirst.mockResolvedValueOnce(null);
      await expect(service.deleteSpace('space-404', platformAdmin)).rejects.toBeInstanceOf(NotFoundException);
      expect(mockPrisma.space.updateMany).not.toHaveBeenCalled();
      expect(mockAudit.record).not.toHaveBeenCalled();
    });

    it('returns 404 and records nothing when a simultaneous request deleted the space first', async () => {
      mockPrisma.space.updateMany.mockResolvedValueOnce({ count: 0 });
      await expect(service.deleteSpace('space-1', deleter)).rejects.toBeInstanceOf(NotFoundException);
      expect(mockAudit.record).not.toHaveBeenCalled();
    });

    it('lets a platform admin delete a space of any school', async () => {
      mockPrisma.space.findFirst.mockResolvedValueOnce({ ...stored, schoolId: 'school-9' });
      await service.deleteSpace('space-1', platformAdmin);
      expect(mockPrisma.space.updateMany).toHaveBeenCalled();
    });

    it('lets a holder of documents:manage delete a space of their school', async () => {
      const manager: AuthenticatedUser = {
        ...staffUser,
        permissions: ['documents:manage'],
        assignments: [{ ...staffUser.assignments[0], permissions: ['documents:manage'] }],
      };
      await service.deleteSpace('space-1', manager);
      expect(mockPrisma.space.updateMany).toHaveBeenCalled();
    });

    it.each([
      ['a space of another school', deleter, 'school-2'],
      ['a staff member without space rights', staffUser, 'school-1'],
      ['a student', studentUser, 'school-1'],
      ['a holder of spaces:update only', { ...deleter, permissions: ['spaces:update'], assignments: [{ ...deleter.assignments[0], permissions: ['spaces:update'] }] }, 'school-1'],
    ])('rejects %s with 403', async (_label, actor, schoolId) => {
      mockPrisma.space.findFirst.mockResolvedValueOnce({ ...stored, schoolId });
      await expect(service.deleteSpace('space-1', actor as AuthenticatedUser)).rejects.toBeInstanceOf(ForbiddenException);
      expect(mockPrisma.space.updateMany).not.toHaveBeenCalled();
      expect(mockAudit.record).not.toHaveBeenCalled();
    });
  });

  describe('updateDocument', () => {
    const existingDoc = {
      id: 'doc-1',
      spaceId: 'space-1',
      title: 'Operating Systems Syllabus',
      author: 'Prof. Tanenbaum',
      tags: 'os,minix',
      createdAt: new Date('2026-09-01T08:00:00.000Z'),
      updatedAt: new Date('2026-09-01T08:00:00.000Z'),
      deletedAt: null,
      space: { schoolId: 'school-1' },
    };

    it('throws NotFoundException if document does not exist', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce(null);

      await expect(
        service.updateDocument('doc-missing', { title: 'New Title' }, schoolAdmin),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws NotFoundException if document is soft-deleted', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce(null); // a deleted document is excluded by the ACTIVE_DOCUMENT filter

      await expect(
        service.updateDocument('doc-1', { title: 'New Title' }, schoolAdmin),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws ForbiddenException if user lacks documents:update permission in space school', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce({
        ...existingDoc,
        space: { schoolId: 'school-2' },
      });

      await expect(
        service.updateDocument('doc-1', { title: 'New Title' }, schoolAdmin),
      ).rejects.toThrow(ForbiddenException);
    });

    it('throws BadRequestException if title is empty string or only whitespace', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce(existingDoc);

      await expect(
        service.updateDocument('doc-1', { title: '   ' }, schoolAdmin),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException if date format is invalid', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce(existingDoc);

      await expect(
        service.updateDocument('doc-1', { date: 'invalid-date-string' }, schoolAdmin),
      ).rejects.toThrow(BadRequestException);
    });

    it('successfully updates title, author, tags, and date, writing hash-chained audit event', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce(existingDoc);

      const newDate = new Date('2026-10-15T09:00:00.000Z');
      const updatedDoc = {
        ...existingDoc,
        title: 'Modern Operating Systems (Rev 3)',
        author: 'Prof. Andrew S. Tanenbaum',
        tags: 'os,minix,linux,kernel',
        createdAt: newDate,
        updatedAt: new Date(),
      };

      mockPrisma.document.update.mockResolvedValueOnce(updatedDoc);
      mockPrisma.documentVersion.findFirst.mockResolvedValueOnce({
        id: 'ver-1',
        versionNo: 1,
        status: 'indexed',
      });

      const result = await service.updateDocument(
        'doc-1',
        {
          title: '  Modern Operating Systems (Rev 3)  ',
          author: 'Prof. Andrew S. Tanenbaum',
          tags: 'os,minix,linux,kernel',
          date: '2026-10-15T09:00:00.000Z',
        },
        schoolAdmin,
      );

      expect(result.id).toBe('doc-1');
      expect(result.title).toBe('Modern Operating Systems (Rev 3)');
      expect(result.author).toBe('Prof. Andrew S. Tanenbaum');
      expect(result.tags).toBe('os,minix,linux,kernel');
      expect(result.createdAt).toEqual(newDate);

      // Verify update payload in Prisma
      expect(mockPrisma.document.update).toHaveBeenCalledWith({
        where: { id: 'doc-1' },
        data: {
          title: 'Modern Operating Systems (Rev 3)',
          author: 'Prof. Andrew S. Tanenbaum',
          tags: 'os,minix,linux,kernel',
          createdAt: newDate,
        },
      });

      // Verify audit event
      expect(mockAudit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          category: 'documents',
          action: 'document_updated',
          entity: { type: 'document', id: 'doc-1' },
          details: expect.objectContaining({
            spaceId: 'space-1',
            schoolId: 'school-1',
            changes: expect.objectContaining({
              title: { from: existingDoc.title, to: 'Modern Operating Systems (Rev 3)' },
              author: { from: existingDoc.author, to: 'Prof. Andrew S. Tanenbaum' },
              tags: { from: existingDoc.tags, to: 'os,minix,linux,kernel' },
              date: { from: existingDoc.createdAt.toISOString(), to: newDate.toISOString() },
            }),
          }),
        }),
      );
    });

    it('platform admin can update document metadata on any school space', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce({
        ...existingDoc,
        space: { schoolId: 'school-arbitrary-99' },
      });

      mockPrisma.document.update.mockResolvedValueOnce({
        ...existingDoc,
        title: 'Platform Admin Edit',
      });
      mockPrisma.documentVersion.findFirst.mockResolvedValueOnce(null);

      const result = await service.updateDocument(
        'doc-1',
        { title: 'Platform Admin Edit' },
        platformAdmin,
      );

      expect(result.title).toBe('Platform Admin Edit');
      expect(mockAudit.record).toHaveBeenCalled();
    });

    it('does not write audit event if no values actually changed', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce(existingDoc);
      mockPrisma.document.update.mockResolvedValueOnce(existingDoc);
      mockPrisma.documentVersion.findFirst.mockResolvedValueOnce(null);

      await service.updateDocument(
        'doc-1',
        {
          title: existingDoc.title,
          author: existingDoc.author,
        },
        schoolAdmin,
      );

      expect(mockAudit.record).not.toHaveBeenCalled();
    });
  });

  describe('uploadPdf', () => {
    const validPdfFile = {
      buffer: Buffer.from('%PDF-1.4\nNative or scanned PDF stream payload'),
      originalname: 'Operating-Systems-101.pdf',
      mimetype: 'application/pdf',
      size: 45,
    } as UploadedFile;

    it('throws NotFoundException if target space does not exist', async () => {
      mockPrisma.space.findFirst.mockResolvedValueOnce(null);

      await expect(
        service.uploadPdf('space-missing', validPdfFile, {}, schoolAdmin),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws ForbiddenException if user lacks documents:create permission in space school', async () => {
      mockPrisma.space.findFirst.mockResolvedValueOnce({
        id: 'space-2',
        schoolId: 'school-2', // Out of scope for schoolAdmin (school-1)
      });

      await expect(
        service.uploadPdf('space-2', validPdfFile, {}, schoolAdmin),
      ).rejects.toThrow(ForbiddenException);
    });

    it('throws BadRequestException if file is missing or empty buffer', async () => {
      mockPrisma.space.findFirst.mockResolvedValue({
        id: 'space-1',
        schoolId: 'school-1',
      });

      await expect(
        service.uploadPdf('space-1', null as unknown as UploadedFile, {}, schoolAdmin),
      ).rejects.toThrow(BadRequestException);

      await expect(
        service.uploadPdf('space-1', { buffer: Buffer.alloc(0) } as UploadedFile, {}, schoolAdmin),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException if validated file is an image and directs to image endpoint', async () => {
      mockPrisma.space.findFirst.mockResolvedValueOnce({
        id: 'space-1',
        schoolId: 'school-1',
      });

      mockFileValidationService.validateFile.mockResolvedValueOnce({
        checksum: 'checksum123',
        mimeType: 'image/png',
        extension: 'png',
        size: 50,
      });

      const imageFile = {
        buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
        originalname: 'image.png',
        mimetype: 'image/png',
      } as UploadedFile;

      await expect(
        service.uploadPdf('space-1', imageFile, {}, schoolAdmin),
      ).rejects.toThrow(/Images should be uploaded via the dedicated image upload endpoint/);
    });

    it('successfully uploads an enterprise Word document (.docx) and queues office_extraction', async () => {
      mockPrisma.space.findFirst.mockResolvedValueOnce({
        id: 'space-1',
        schoolId: 'school-1',
      });

      mockFileValidationService.validateFile.mockResolvedValueOnce({
        checksum: 'docx-checksum-hex',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        extension: 'docx',
        size: 1024,
      });

      let createdJobStep = '';
      mockPrisma.document.create.mockImplementation(async ({ data }: any) => ({
        ...data,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      }));
      mockPrisma.documentVersion.create.mockImplementation(async ({ data }: any) => ({
        ...data,
        createdAt: new Date(),
        updatedAt: new Date(),
      }));
      mockPrisma.processingJob.create.mockImplementation(async ({ data }: any) => {
        createdJobStep = data.step;
        return {
          ...data,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
      });

      const docxFile = {
        buffer: Buffer.from('PK\x03\x04...word/document.xml...'),
        originalname: 'Assignment-1.docx',
        mimetype: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      } as UploadedFile;

      const result = await service.uploadPdf('space-1', docxFile, {}, schoolAdmin);

      expect(result.title).toBe('Assignment-1');
      expect(result.currentVersion?.mimeType).toBe(
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      );
      expect(createdJobStep).toBe('office_extraction');
      expect(mockStorageService.save).toHaveBeenCalledWith(
        expect.stringMatching(/^spaces\/space-1\/docs\/[a-f0-9-]+\/v1\.docx$/),
        docxFile.buffer,
      );
      expect(mockProcessingQueueService.enqueueJob).toHaveBeenCalledWith(
        expect.objectContaining({
          mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          targetStep: 'office_extraction',
        }),
      );
    });

    it('successfully uploads an enterprise PowerPoint (.pptx) and queues slide_extraction', async () => {
      mockPrisma.space.findFirst.mockResolvedValueOnce({
        id: 'space-1',
        schoolId: 'school-1',
      });

      mockFileValidationService.validateFile.mockResolvedValueOnce({
        checksum: 'pptx-checksum-hex',
        mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        extension: 'pptx',
        size: 2048,
      });

      let createdJobStep = '';
      mockPrisma.processingJob.create.mockImplementation(async ({ data }: any) => {
        createdJobStep = data.step;
        return { ...data, createdAt: new Date(), updatedAt: new Date() };
      });

      const pptxFile = {
        buffer: Buffer.from('PK\x03\x04...ppt/presentation.xml...'),
        originalname: 'Lecture-01.pptx',
        mimetype: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      } as UploadedFile;

      await service.uploadPdf('space-1', pptxFile, {}, schoolAdmin);

      expect(createdJobStep).toBe('slide_extraction');
      expect(mockStorageService.save).toHaveBeenCalledWith(
        expect.stringMatching(/^spaces\/space-1\/docs\/[a-f0-9-]+\/v1\.pptx$/),
        pptxFile.buffer,
      );
    });

    it('successfully uploads an enterprise Excel (.xlsx) and queues tabular_extraction', async () => {
      mockPrisma.space.findFirst.mockResolvedValueOnce({
        id: 'space-1',
        schoolId: 'school-1',
      });

      mockFileValidationService.validateFile.mockResolvedValueOnce({
        checksum: 'xlsx-checksum-hex',
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        extension: 'xlsx',
        size: 512,
      });

      let createdJobStep = '';
      mockPrisma.processingJob.create.mockImplementation(async ({ data }: any) => {
        createdJobStep = data.step;
        return { ...data, createdAt: new Date(), updatedAt: new Date() };
      });

      const xlsxFile = {
        buffer: Buffer.from('PK\x03\x04...xl/workbook.xml...'),
        originalname: 'Grades.xlsx',
        mimetype: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      } as UploadedFile;

      await service.uploadPdf('space-1', xlsxFile, {}, schoolAdmin);

      expect(createdJobStep).toBe('tabular_extraction');
      expect(mockStorageService.save).toHaveBeenCalledWith(
        expect.stringMatching(/^spaces\/space-1\/docs\/[a-f0-9-]+\/v1\.xlsx$/),
        xlsxFile.buffer,
      );
    });

    it('successfully uploads a Markdown (.md) or Text document and queues text_chunking', async () => {
      mockPrisma.space.findFirst.mockResolvedValueOnce({
        id: 'space-1',
        schoolId: 'school-1',
      });

      mockFileValidationService.validateFile.mockResolvedValueOnce({
        checksum: 'md-checksum-hex',
        mimeType: 'text/markdown',
        extension: 'md',
        size: 256,
      });

      let createdJobStep = '';
      mockPrisma.processingJob.create.mockImplementation(async ({ data }: any) => {
        createdJobStep = data.step;
        return { ...data, createdAt: new Date(), updatedAt: new Date() };
      });

      const mdFile = {
        buffer: Buffer.from('# Chapter 1: Introduction\n\nContent here.'),
        originalname: 'README.md',
        mimetype: 'text/markdown',
      } as UploadedFile;

      await service.uploadPdf('space-1', mdFile, {}, schoolAdmin);

      expect(createdJobStep).toBe('text_chunking');
      expect(mockStorageService.save).toHaveBeenCalledWith(
        expect.stringMatching(/^spaces\/space-1\/docs\/[a-f0-9-]+\/v1\.md$/),
        mdFile.buffer,
      );
    });

    it('successfully uploads a native PDF, stores file, creates version with status pending, and enqueues job', async () => {
      mockPrisma.space.findFirst.mockResolvedValueOnce({
        id: 'space-1',
        schoolId: 'school-1',
      });

      mockFileValidationService.validateFile.mockResolvedValueOnce({
        checksum: 'sha256-checksum-hex',
        mimeType: 'application/pdf',
        extension: 'pdf',
        size: validPdfFile.buffer.length,
      });

      mockPrisma.document.create.mockImplementation(async ({ data }: any) => ({
        ...data,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      }));

      mockPrisma.documentVersion.create.mockImplementation(async ({ data }: any) => ({
        ...data,
        createdAt: new Date(),
        updatedAt: new Date(),
      }));

      mockPrisma.processingJob.create.mockImplementation(async ({ data }: any) => ({
        ...data,
        createdAt: new Date(),
        updatedAt: new Date(),
      }));

      const result = await service.uploadPdf(
        'space-1',
        validPdfFile,
        {
          title: 'Custom OS Syllabus',
          author: 'Prof. Tanenbaum',
          tags: 'os,minix,kernel',
        },
        schoolAdmin,
      );

      // Verify returned document entity
      expect(result.title).toBe('Custom OS Syllabus');
      expect(result.author).toBe('Prof. Tanenbaum');
      expect(result.tags).toBe('os,minix,kernel');
      expect(result.spaceId).toBe('space-1');

      // Verify version 1 status is pending
      expect(result.currentVersion).toBeDefined();
      expect(result.currentVersion?.versionNo).toBe(1);
      expect(result.currentVersion?.status).toBe('pending');
      expect(result.currentVersion?.checksum).toBe('sha256-checksum-hex');

      // #111: the new document points at its first version
      expect(mockPrisma.document.update).toHaveBeenCalledWith({
        where: { id: result.id },
        data: { currentVersionId: result.currentVersion?.id },
      });
      expect(result.currentVersion?.mimeType).toBe('application/pdf');

      // Verify file was saved via StorageService
      expect(mockStorageService.save).toHaveBeenCalledWith(
        expect.stringMatching(/^spaces\/space-1\/docs\/[a-f0-9-]+\/v1\.pdf$/),
        validPdfFile.buffer,
      );

      // Verify processing job was enqueued
      expect(mockProcessingQueueService.enqueueJob).toHaveBeenCalledWith(
        expect.objectContaining({
          jobId: expect.any(String),
          versionId: expect.any(String),
          documentId: expect.any(String),
          spaceId: 'space-1',
          mimeType: 'application/pdf',
        }),
      );
    });

    it('uploads a scanned PDF and sanitizes title from originalname when title not provided', async () => {
      mockPrisma.space.findFirst.mockResolvedValueOnce({
        id: 'space-1',
        schoolId: 'school-1',
      });

      mockFileValidationService.validateFile.mockResolvedValueOnce({
        checksum: 'scanned-pdf-checksum',
        mimeType: 'application/pdf',
        extension: 'pdf',
        size: 100,
      });

      mockPrisma.document.create.mockImplementation(async ({ data }: any) => ({
        ...data,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      }));

      mockPrisma.documentVersion.create.mockImplementation(async ({ data }: any) => ({
        ...data,
        createdAt: new Date(),
        updatedAt: new Date(),
      }));

      const scannedFile = {
        buffer: Buffer.from('%PDF-1.5 scanned image wrapper'),
        originalname: 'Scanned-Math-Exam-2026.pdf',
        mimetype: 'application/pdf',
      } as UploadedFile;

      const result = await service.uploadPdf('space-1', scannedFile, {}, schoolAdmin);

      expect(result.title).toBe('Scanned-Math-Exam-2026');
      expect(result.author).toBe('School Admin'); // Falls back to actor fullName
      expect(result.currentVersion?.status).toBe('pending');
    });

    it('cleans up written storage file if database transaction fails', async () => {
      mockPrisma.space.findFirst.mockResolvedValueOnce({
        id: 'space-1',
        schoolId: 'school-1',
      });

      mockFileValidationService.validateFile.mockResolvedValueOnce({
        checksum: 'sha256-hex',
        mimeType: 'application/pdf',
        extension: 'pdf',
        size: 50,
      });

      mockPrisma.$transaction.mockRejectedValueOnce(new Error('Deadlock in MySQL'));

      await expect(
        service.uploadPdf('space-1', validPdfFile, {}, schoolAdmin),
      ).rejects.toThrow('Deadlock in MySQL');

      // Verifies storage was cleaned up
      expect(mockStorageService.delete).toHaveBeenCalledWith(
        expect.stringMatching(/^spaces\/space-1\/docs\/[a-f0-9-]+\/v1\.pdf$/),
      );
    });
  });

  describe('uploadImage', () => {
    const validJpegFile = {
      buffer: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0x03]),
      originalname: 'Whiteboard-Notes.jpg',
      mimetype: 'image/jpeg',
      size: 7,
    } as UploadedFile;

    it('throws NotFoundException if space does not exist', async () => {
      mockPrisma.space.findFirst.mockResolvedValueOnce(null);

      await expect(
        service.uploadImage('space-unknown', validJpegFile, {}, schoolAdmin),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws ForbiddenException if user lacks rights to space school', async () => {
      mockPrisma.space.findFirst.mockResolvedValueOnce({
        id: 'space-2',
        schoolId: 'school-2',
      });

      await expect(
        service.uploadImage('space-2', validJpegFile, {}, schoolAdmin),
      ).rejects.toThrow(ForbiddenException);
    });

    it('throws BadRequestException if file is missing or empty buffer', async () => {
      mockPrisma.space.findFirst.mockResolvedValue({
        id: 'space-1',
        schoolId: 'school-1',
      });

      await expect(
        service.uploadImage('space-1', null as unknown as UploadedFile, {}, schoolAdmin),
      ).rejects.toThrow(BadRequestException);

      await expect(
        service.uploadImage('space-1', { buffer: Buffer.alloc(0) } as UploadedFile, {}, schoolAdmin),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException if file is not an image (e.g. PDF)', async () => {
      mockPrisma.space.findFirst.mockResolvedValueOnce({
        id: 'space-1',
        schoolId: 'school-1',
      });

      mockFileValidationService.validateFile.mockResolvedValueOnce({
        checksum: 'pdf-checksum',
        mimeType: 'application/pdf',
        extension: 'pdf',
        size: 50,
      });

      const pdfFile = {
        buffer: Buffer.from('%PDF-1.4'),
        originalname: 'file.pdf',
        mimetype: 'application/pdf',
      } as UploadedFile;

      await expect(
        service.uploadImage('space-1', pdfFile, {}, schoolAdmin),
      ).rejects.toThrow(/Only JPEG, PNG, and HEIC images are supported/);
    });

    it('uploads a JPEG image and queues it for OCR', async () => {
      mockPrisma.space.findFirst.mockResolvedValueOnce({
        id: 'space-1',
        schoolId: 'school-1',
      });

      mockFileValidationService.validateFile.mockResolvedValueOnce({
        checksum: 'jpeg-checksum-123',
        mimeType: 'image/jpeg',
        extension: 'jpg',
        size: 7,
      });

      mockPrisma.document.create.mockImplementation(async ({ data }: any) => ({
        ...data,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      }));

      mockPrisma.documentVersion.create.mockImplementation(async ({ data }: any) => ({
        ...data,
        createdAt: new Date(),
        updatedAt: new Date(),
      }));

      mockPrisma.processingJob.create.mockImplementation(async ({ data }: any) => ({
        ...data,
        createdAt: new Date(),
        updatedAt: new Date(),
      }));

      const result = await service.uploadImage(
        'space-1',
        validJpegFile,
        {
          title: 'Classroom Whiteboard Session',
          author: 'Alice Lecturer',
          tags: 'ocr,whiteboard',
        },
        schoolAdmin,
      );

      expect(result.title).toBe('Classroom Whiteboard Session');
      expect(result.author).toBe('Alice Lecturer');
      expect(result.currentVersion?.status).toBe('pending');
      expect(result.currentVersion?.mimeType).toBe('image/jpeg');
      expect(result.currentVersion?.pageCount).toBe(1);

      // Verify StorageService save
      expect(mockStorageService.save).toHaveBeenCalledWith(
        expect.stringMatching(/^spaces\/space-1\/docs\/[a-f0-9-]+\/v1\.jpg$/),
        validJpegFile.buffer,
      );

      // Verify ProcessingJob step is ocr
      expect(mockPrisma.processingJob.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          step: 'ocr',
          status: 'pending',
          pageCount: 1,
        }),
      });

      // Verify queue targeting OCR
      expect(mockProcessingQueueService.enqueueJob).toHaveBeenCalledWith(
        expect.objectContaining({
          targetStep: 'ocr',
          mimeType: 'image/jpeg',
        }),
      );
    });

    it('uploads a PNG image and queues it for OCR', async () => {
      mockPrisma.space.findFirst.mockResolvedValueOnce({
        id: 'space-1',
        schoolId: 'school-1',
      });

      const pngFile = {
        buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]),
        originalname: 'diagram.png',
        mimetype: 'image/png',
      } as UploadedFile;

      mockFileValidationService.validateFile.mockResolvedValueOnce({
        checksum: 'png-checksum-456',
        mimeType: 'image/png',
        extension: 'png',
        size: 6,
      });

      mockPrisma.document.create.mockImplementation(async ({ data }: any) => ({
        ...data,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      }));

      mockPrisma.documentVersion.create.mockImplementation(async ({ data }: any) => ({
        ...data,
        createdAt: new Date(),
        updatedAt: new Date(),
      }));

      mockPrisma.processingJob.create.mockImplementation(async ({ data }: any) => ({
        ...data,
        createdAt: new Date(),
        updatedAt: new Date(),
      }));

      const result = await service.uploadImage('space-1', pngFile, {}, schoolAdmin);

      expect(result.title).toBe('diagram');
      expect(result.currentVersion?.mimeType).toBe('image/png');
      expect(mockProcessingQueueService.enqueueJob).toHaveBeenCalledWith(
        expect.objectContaining({ targetStep: 'ocr' }),
      );
    });

    it('converts HEIC to JPEG for OCR and saves the converted format', async () => {
      mockPrisma.space.findFirst.mockResolvedValueOnce({
        id: 'space-1',
        schoolId: 'school-1',
      });

      const heicFile = {
        buffer: Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63]),
        originalname: 'mobile-photo.heic',
        mimetype: 'image/heic',
      } as UploadedFile;

      mockFileValidationService.validateFile.mockResolvedValueOnce({
        checksum: 'heic-original-checksum',
        mimeType: 'image/heic',
        extension: 'heic',
        size: 12,
      });

      mockPrisma.document.create.mockImplementation(async ({ data }: any) => ({
        ...data,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      }));

      mockPrisma.documentVersion.create.mockImplementation(async ({ data }: any) => ({
        ...data,
        createdAt: new Date(),
        updatedAt: new Date(),
      }));

      mockPrisma.processingJob.create.mockImplementation(async ({ data }: any) => ({
        ...data,
        createdAt: new Date(),
        updatedAt: new Date(),
      }));

      const result = await service.uploadImage('space-1', heicFile, {}, schoolAdmin);

      // Converted to JPEG for OCR
      expect(mockImageConversionService.prepareImageForOcr).toHaveBeenCalledWith(
        heicFile.buffer,
        'image/heic',
      );
      expect(result.currentVersion?.mimeType).toBe('image/jpeg');
      expect(mockStorageService.save).toHaveBeenCalledWith(
        expect.stringMatching(/^spaces\/space-1\/docs\/[a-f0-9-]+\/v1\.jpg$/),
        expect.any(Buffer),
      );
    });

    it('cleans up written storage file if database transaction fails', async () => {
      mockPrisma.space.findFirst.mockResolvedValueOnce({
        id: 'space-1',
        schoolId: 'school-1',
      });

      mockFileValidationService.validateFile.mockResolvedValueOnce({
        checksum: 'checksum-error',
        mimeType: 'image/jpeg',
        extension: 'jpg',
        size: 7,
      });

      mockPrisma.$transaction.mockRejectedValueOnce(new Error('DB failure'));

      await expect(
        service.uploadImage('space-1', validJpegFile, {}, schoolAdmin),
      ).rejects.toThrow('DB failure');

      expect(mockStorageService.delete).toHaveBeenCalledWith(
        expect.stringMatching(/^spaces\/space-1\/docs\/[a-f0-9-]+\/v1\.jpg$/),
      );
    });
  });

  describe('getDocumentVersionStream', () => {
    const mockDocument = {
      id: 'doc-123',
      spaceId: 'space-1',
      title: 'Advanced Computer Architecture',
      deletedAt: null,
      space: { id: 'space-1', schoolId: 'school-1', privacy: 'public' },
      access: [],
    };

    const mockVersion1 = {
      id: 'ver-v1',
      documentId: 'doc-123',
      versionNo: 1,
      status: 'available' as const,
      storageKey: 'spaces/space-1/docs/doc-123/v1.pdf',
      mimeType: 'application/pdf',
      checksum: 'sha256-v1-checksum',
      updatedAt: new Date('2026-11-01T10:00:00Z'),
    };

    const mockVersion2 = {
      id: 'ver-v2',
      documentId: 'doc-123',
      versionNo: 2,
      status: 'available' as const,
      storageKey: 'spaces/space-1/docs/doc-123/v2.pdf',
      mimeType: 'application/pdf',
      checksum: 'sha256-v2-checksum',
      updatedAt: new Date('2026-11-05T10:00:00Z'),
    };

    it('throws NotFoundException if document does not exist', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce(null);

      await expect(
        service.getDocumentVersionStream({
          documentId: 'doc-missing',
          actor: platformAdmin,
        }),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws NotFoundException if document is soft-deleted', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce(null); // a deleted document is excluded by the ACTIVE_DOCUMENT filter

      await expect(
        service.getDocumentVersionStream({
          documentId: 'doc-123',
          actor: platformAdmin,
        }),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws NotFoundException if requested version is not found', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce(mockDocument);
      mockPrisma.documentVersion.findFirst.mockResolvedValueOnce(null);

      await expect(
        service.getDocumentVersionStream({
          documentId: 'doc-123',
          versionRef: '99',
          actor: platformAdmin,
        }),
      ).rejects.toThrow(/Version 99 not found/);
    });

    it('platform admin can download any version of any document without restriction', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce(mockDocument);
      mockPrisma.documentVersion.findFirst.mockResolvedValueOnce(mockVersion1);

      const result = await service.getDocumentVersionStream({
        documentId: 'doc-123',
        versionRef: '1',
        actor: platformAdmin,
      });

      expect(result.statusCode).toBe(200);
      expect(result.headers['Content-Type']).toBe('application/pdf');
      expect(result.headers['Content-Length']).toBe(1000);
      expect(result.headers['Accept-Ranges']).toBe('bytes');
      expect(result.filename).toBe('Advanced Computer Architecture.pdf');
      expect(mockStorageService.read).toHaveBeenCalledWith(mockVersion1.storageKey, {
        start: 0,
        end: 999,
      });
    });

    it('school admin can download any version (current or historical) of documents in their school', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce(mockDocument);
      // Historical version 1 requested
      mockPrisma.documentVersion.findFirst.mockResolvedValueOnce(mockVersion1);

      const result = await service.getDocumentVersionStream({
        documentId: 'doc-123',
        versionRef: '1',
        actor: schoolAdmin,
      });

      expect(result.statusCode).toBe(200);
      expect(result.filename).toBe('Advanced Computer Architecture.pdf');
    });

    it('throws ForbiddenException if user belongs to a different school', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce(mockDocument);
      mockPrisma.documentVersion.findFirst.mockResolvedValueOnce(mockVersion2);

      await expect(
        service.getDocumentVersionStream({
          documentId: 'doc-123',
          actor: otherSchoolUser,
        }),
      ).rejects.toThrow(/You do not have access to documents in this school/);
    });

    /** The student asks for the current version (v2), not cited in their answers. */
    const currentVersionNotCited = () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce(mockDocument);
      mockPrisma.documentVersion.findFirst
        .mockResolvedValueOnce(mockVersion2) // target version
        .mockResolvedValueOnce(mockVersion2); // latest version
      mockPrisma.messageReference.findFirst.mockResolvedValueOnce(null);
    };

    it('student cannot download a document without publication rules (a draft, #109)', async () => {
      currentVersionNotCited();
      mockPrisma.document.findFirst.mockResolvedValueOnce(null);

      await expect(
        service.getDocumentVersionStream({ documentId: 'doc-123', actor: studentUser }),
      ).rejects.toThrow(/This document is not published to your school, role, class, group or account/);
    });

    it('student can download the current version of a document published to them (#109)', async () => {
      currentVersionNotCited();
      mockPrisma.document.findFirst.mockResolvedValueOnce({ id: 'doc-123' });

      const result = await service.getDocumentVersionStream({ documentId: 'doc-123', actor: studentUser });

      expect(result.statusCode).toBe(200);
      // #112: for a reader, "latest" and "current" mean the newest available version
      expect(mockPrisma.documentVersion.findFirst.mock.calls[0][0].where).toEqual({ documentId: 'doc-123', status: 'available' });
      expect(mockPrisma.documentVersion.findFirst.mock.calls[1][0].where).toEqual({ documentId: 'doc-123', status: 'available' });
      expect(result.headers['Content-Disposition']).toContain('attachment');
      // The rules are checked in the database, on this document only, and never for a deleted one.
      const where = mockPrisma.document.findFirst.mock.calls[1][0].where;
      expect(where.AND[0]).toEqual({ id: 'doc-123', deletedAt: null, space: { deletedAt: null } });
      expect(where.AND[1].OR).toContainEqual(expect.objectContaining({ access: expect.anything() }));
    });

    it('document managers of the school skip the publication rules', async () => {
      const manager = {
        ...staffUser,
        assignments: [{ ...staffUser.assignments[0], permissions: ['documents:manage'] }],
      };
      mockPrisma.document.findFirst.mockResolvedValueOnce(mockDocument);
      mockPrisma.documentVersion.findFirst.mockResolvedValueOnce(mockVersion1);

      const result = await service.getDocumentVersionStream({ documentId: 'doc-123', versionRef: '1', actor: manager });

      expect(result.statusCode).toBe(200);
      expect(mockPrisma.document.findFirst).toHaveBeenCalledTimes(1);
    });

    it('a manager downloading "latest" gets the newest version, whatever its status (#112)', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce(mockDocument);
      mockPrisma.documentVersion.findFirst.mockResolvedValueOnce(mockVersion2);
      await service.getDocumentVersionStream({ documentId: 'doc-123', actor: schoolAdmin });
      expect(mockPrisma.documentVersion.findFirst.mock.calls[0][0].where).toEqual({ documentId: 'doc-123' });
    });

    it('a reader with documents:read but not documents:manage is not a manager', async () => {
      const reader = {
        ...staffUser,
        assignments: [{ ...staffUser.assignments[0], permissions: ['documents:read'] }],
      };
      currentVersionNotCited();
      mockPrisma.document.findFirst.mockResolvedValueOnce(null);

      await expect(service.getDocumentVersionStream({ documentId: 'doc-123', actor: reader })).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('throws ForbiddenException if non-manager tries to download historical version not cited in their answers', async () => {
      mockPrisma.document.findFirst
        .mockResolvedValueOnce(mockDocument)
        .mockResolvedValueOnce({ id: 'doc-123' });
      // Requesting historical version 1:
      mockPrisma.documentVersion.findFirst
        .mockResolvedValueOnce(mockVersion1) // target version 1
        .mockResolvedValueOnce(mockVersion2); // latest version is version 2!

      // Not cited:
      mockPrisma.messageReference.findFirst.mockResolvedValueOnce(null);

      await expect(
        service.getDocumentVersionStream({
          documentId: 'doc-123',
          versionRef: '1',
          actor: studentUser,
        }),
      ).rejects.toThrow(
        /Historical document versions can only be accessed by document managers or when cited in your conversations/,
      );
    });

    it('student can download historical version when it is cited in their conversation answer', async () => {
      mockPrisma.document.findFirst
        .mockResolvedValueOnce(mockDocument)
        .mockResolvedValueOnce({ id: 'doc-123' });
      mockPrisma.documentVersion.findFirst.mockResolvedValueOnce(mockVersion1);

      // Cited in user's own answers!
      mockPrisma.messageReference.findFirst.mockResolvedValueOnce({ id: 'ref-1' });

      const result = await service.getDocumentVersionStream({
        documentId: 'doc-123',
        versionRef: '1',
        actor: studentUser,
      });

      expect(result.statusCode).toBe(200);
      expect(result.filename).toBe('Advanced Computer Architecture.pdf');
    });

    it('student cannot download a cited version once publication access has been removed (#127)', async () => {
      mockPrisma.document.findFirst
        .mockResolvedValueOnce(mockDocument)
        .mockResolvedValueOnce(null);
      mockPrisma.documentVersion.findFirst.mockResolvedValueOnce(mockVersion1);

      await expect(
        service.getDocumentVersionStream({
          documentId: 'doc-123',
          versionRef: '1',
          actor: studentUser,
        }),
      ).rejects.toThrow(/This document is not published to your school, role, class, group or account/);
      expect(mockPrisma.messageReference.findFirst).not.toHaveBeenCalled();
    });

    it('student cannot download a cited version whose status is no longer available (#127)', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce(mockDocument);
      mockPrisma.documentVersion.findFirst.mockResolvedValueOnce({ ...mockVersion1, status: 'error' as const });

      await expect(
        service.getDocumentVersionStream({
          documentId: 'doc-123',
          versionRef: '1',
          actor: studentUser,
        }),
      ).rejects.toThrow(/This document is not published to your school, role, class, group or account/);
      expect(mockPrisma.messageReference.findFirst).not.toHaveBeenCalled();
    });

    it('handles HTTP range request with 206 Partial Content (bytes=0-499)', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce(mockDocument);
      mockPrisma.documentVersion.findFirst.mockResolvedValueOnce(mockVersion1);

      const result = await service.getDocumentVersionStream({
        documentId: 'doc-123',
        actor: platformAdmin,
        rangeHeader: 'bytes=0-499',
      });

      expect(result.statusCode).toBe(206);
      expect(result.headers['Content-Range']).toBe('bytes 0-499/1000');
      expect(result.headers['Content-Length']).toBe(500);
      expect(mockStorageService.read).toHaveBeenCalledWith(mockVersion1.storageKey, {
        start: 0,
        end: 499,
      });
    });

    it('handles open-ended range request (bytes=500-)', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce(mockDocument);
      mockPrisma.documentVersion.findFirst.mockResolvedValueOnce(mockVersion1);

      const result = await service.getDocumentVersionStream({
        documentId: 'doc-123',
        actor: platformAdmin,
        rangeHeader: 'bytes=500-',
      });

      expect(result.statusCode).toBe(206);
      expect(result.headers['Content-Range']).toBe('bytes 500-999/1000');
      expect(result.headers['Content-Length']).toBe(500);
      expect(mockStorageService.read).toHaveBeenCalledWith(mockVersion1.storageKey, {
        start: 500,
        end: 999,
      });
    });

    it('handles suffix range request (bytes=-200)', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce(mockDocument);
      mockPrisma.documentVersion.findFirst.mockResolvedValueOnce(mockVersion1);

      const result = await service.getDocumentVersionStream({
        documentId: 'doc-123',
        actor: platformAdmin,
        rangeHeader: 'bytes=-200',
      });

      expect(result.statusCode).toBe(206);
      expect(result.headers['Content-Range']).toBe('bytes 800-999/1000');
      expect(result.headers['Content-Length']).toBe(200);
      expect(mockStorageService.read).toHaveBeenCalledWith(mockVersion1.storageKey, {
        start: 800,
        end: 999,
      });
    });

    it('throws RangeNotSatisfiableException when range is beyond file bounds', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce(mockDocument);
      mockPrisma.documentVersion.findFirst.mockResolvedValueOnce(mockVersion1);

      await expect(
        service.getDocumentVersionStream({
          documentId: 'doc-123',
          actor: platformAdmin,
          rangeHeader: 'bytes=2000-',
        }),
      ).rejects.toThrow(RangeNotSatisfiableException);
    });

    it('sets inline Content-Disposition when disposition is inline for viewer streaming', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce(mockDocument);
      mockPrisma.documentVersion.findFirst.mockResolvedValueOnce(mockVersion1);

      const result = await service.getDocumentVersionStream({
        documentId: 'doc-123',
        actor: platformAdmin,
        disposition: 'inline',
      });

      expect(result.headers['Content-Disposition']).toMatch(/^inline;/);
    });
  });

  describe('replaceDocumentVersion', () => {
    const existingDoc = {
      id: 'doc-1',
      spaceId: 'space-1',
      title: 'Operating Systems Syllabus',
      author: 'Prof. Tanenbaum',
      tags: 'os,minix',
      createdAt: new Date('2026-09-01T08:00:00.000Z'),
      updatedAt: new Date('2026-09-01T08:00:00.000Z'),
      deletedAt: null,
      space: { schoolId: 'school-1' },
    };

    const mockPdfFile = {
      buffer: Buffer.from('%PDF-1.4\nNew revision content for OS Syllabus'),
      originalname: 'OS-Syllabus-2026-Rev2.pdf',
      mimetype: 'application/pdf',
      size: 50,
    } as UploadedFile;

    it('throws NotFoundException if target document does not exist', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce(null);

      await expect(
        service.replaceDocumentVersion('doc-missing', mockPdfFile, schoolAdmin),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws NotFoundException if target document is soft-deleted', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce(null); // a deleted document is excluded by the ACTIVE_DOCUMENT filter

      await expect(
        service.replaceDocumentVersion('doc-1', mockPdfFile, schoolAdmin),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws ForbiddenException if user lacks documents:update permission in space school', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce({
        ...existingDoc,
        space: { schoolId: 'school-2' },
      });

      await expect(
        service.replaceDocumentVersion('doc-1', mockPdfFile, schoolAdmin),
      ).rejects.toThrow(ForbiddenException);
    });

    it('throws BadRequestException if replacement file is missing or empty buffer', async () => {
      mockPrisma.document.findFirst.mockResolvedValue(existingDoc);

      await expect(
        service.replaceDocumentVersion('doc-1', null as unknown as UploadedFile, schoolAdmin),
      ).rejects.toThrow(BadRequestException);

      await expect(
        service.replaceDocumentVersion('doc-1', { buffer: Buffer.alloc(0) } as UploadedFile, schoolAdmin),
      ).rejects.toThrow(BadRequestException);
    });

    it('successfully replaces document with incremented version (v1 -> v2) for PDF, saves to storage, and queues ingestion job', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce(existingDoc);

      mockFileValidationService.validateFile.mockResolvedValueOnce({
        checksum: 'v2-pdf-checksum-hex',
        mimeType: 'application/pdf',
        extension: 'pdf',
        size: mockPdfFile.buffer.length,
      });

      // Existing latest version is v1
      mockPrisma.documentVersion.findFirst.mockResolvedValueOnce({
        id: 'ver-1',
        versionNo: 1,
      });

      let createdVersionRecord: any;
      let createdJobRecord: any;
      mockPrisma.documentVersion.create.mockImplementation(async ({ data }: any) => {
        createdVersionRecord = {
          ...data,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        return createdVersionRecord;
      });

      mockPrisma.processingJob.create.mockImplementation(async ({ data }: any) => {
        createdJobRecord = {
          ...data,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        return createdJobRecord;
      });

      mockPrisma.document.update.mockResolvedValueOnce({
        ...existingDoc,
        updatedAt: new Date(),
      });

      const result = await service.replaceDocumentVersion('doc-1', mockPdfFile, schoolAdmin);

      // Verify returned document entity has version 2 with status pending
      expect(result.id).toBe('doc-1');
      expect(result.currentVersion?.versionNo).toBe(2);
      expect(result.currentVersion?.status).toBe('pending');
      expect(result.currentVersion?.mimeType).toBe('application/pdf');

      // Verify storage key incremented to v2
      expect(mockStorageService.save).toHaveBeenCalledWith(
        'spaces/space-1/docs/doc-1/v2.pdf',
        mockPdfFile.buffer,
      );

      // Verify processing job step
      expect(createdJobRecord.step).toBe('ingestion');
      expect(createdJobRecord.status).toBe('pending');

      // Verify processing queue dispatch
      expect(mockProcessingQueueService.enqueueJob).toHaveBeenCalledWith(
        expect.objectContaining({
          documentId: 'doc-1',
          spaceId: 'space-1',
          storageKey: 'spaces/space-1/docs/doc-1/v2.pdf',
          mimeType: 'application/pdf',
        }),
      );

      // #111: the new version becomes the current one
      const docUpdate = mockPrisma.document.update.mock.calls.find(([args]: any) => args.data.currentVersionId);
      expect(docUpdate?.[0].data.currentVersionId).toBe(mockPrisma.documentVersion.create.mock.calls[0][0].data.id);

      // Verify audit event
      expect(mockAudit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          category: 'documents',
          action: 'document_replaced',
          entity: { type: 'document', id: 'doc-1' },
          details: expect.objectContaining({
            versionNo: 2,
            spaceId: 'space-1',
            schoolId: 'school-1',
            checksum: 'v2-pdf-checksum-hex',
            mimeType: 'application/pdf',
          }),
        }),
      );
    });

    it('successfully replaces document with Word document (.docx) and queues office_extraction', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce(existingDoc);

      const docxFile = {
        buffer: Buffer.from('PK\x03\x04...word/document.xml...'),
        originalname: 'Syllabus-v2.docx',
        mimetype: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      } as UploadedFile;

      mockFileValidationService.validateFile.mockResolvedValueOnce({
        checksum: 'docx-checksum',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        extension: 'docx',
        size: docxFile.buffer.length,
      });

      mockPrisma.documentVersion.findFirst.mockResolvedValueOnce({
        versionNo: 2, // existing version is 2, next should be 3!
      });

      let createdJobStep = '';
      mockPrisma.processingJob.create.mockImplementation(async ({ data }: any) => {
        createdJobStep = data.step;
        return { ...data, createdAt: new Date(), updatedAt: new Date() };
      });
      mockPrisma.document.update.mockResolvedValueOnce(existingDoc);

      const result = await service.replaceDocumentVersion('doc-1', docxFile, schoolAdmin);

      expect(result.currentVersion?.versionNo).toBe(3);
      expect(createdJobStep).toBe('office_extraction');
      expect(mockStorageService.save).toHaveBeenCalledWith(
        'spaces/space-1/docs/doc-1/v3.docx',
        docxFile.buffer,
      );
      expect(mockProcessingQueueService.enqueueJob).toHaveBeenCalledWith(
        expect.objectContaining({
          mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          targetStep: 'office_extraction',
        }),
      );
    });

    it('successfully replaces document with HEIC photo, converts to JPEG, and queues OCR', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce(existingDoc);

      const heicFile = {
        buffer: Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63]),
        originalname: 'whiteboard-v2.heic',
        mimetype: 'image/heic',
      } as UploadedFile;

      mockFileValidationService.validateFile.mockResolvedValueOnce({
        checksum: 'heic-checksum',
        mimeType: 'image/heic',
        extension: 'heic',
        size: 12,
      });

      mockPrisma.documentVersion.findFirst.mockResolvedValueOnce({
        versionNo: 1,
      });
      mockPrisma.document.update.mockResolvedValueOnce(existingDoc);

      let createdJobStep = '';
      mockPrisma.processingJob.create.mockImplementation(async ({ data }: any) => {
        createdJobStep = data.step;
        return { ...data, createdAt: new Date(), updatedAt: new Date() };
      });

      const result = await service.replaceDocumentVersion('doc-1', heicFile, schoolAdmin);

      expect(result.currentVersion?.versionNo).toBe(2);
      expect(result.currentVersion?.mimeType).toBe('image/jpeg');
      expect(createdJobStep).toBe('ocr');
      expect(mockImageConversionService.prepareImageForOcr).toHaveBeenCalledWith(
        heicFile.buffer,
        'image/heic',
      );
      expect(mockStorageService.save).toHaveBeenCalledWith(
        'spaces/space-1/docs/doc-1/v2.jpg',
        expect.any(Buffer),
      );
    });

    it('cleans up written storage file if database transaction fails', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce(existingDoc);

      mockFileValidationService.validateFile.mockResolvedValueOnce({
        checksum: 'v2-pdf-checksum',
        mimeType: 'application/pdf',
        extension: 'pdf',
        size: mockPdfFile.buffer.length,
      });

      mockPrisma.documentVersion.findFirst.mockResolvedValueOnce({
        versionNo: 1,
      });

      mockPrisma.documentVersion.create.mockRejectedValueOnce(new Error('Prisma write deadlock'));

      await expect(
        service.replaceDocumentVersion('doc-1', mockPdfFile, schoolAdmin),
      ).rejects.toThrow('Prisma write deadlock');

      expect(mockStorageService.delete).toHaveBeenCalledWith(
        'spaces/space-1/docs/doc-1/v2.pdf',
      );
    });

    it('rejects replacement if the document was soft-deleted before FOR UPDATE acquired', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce(existingDoc);
      mockFileValidationService.validateFile.mockResolvedValueOnce({
        checksum: 'v2-pdf-checksum',
        mimeType: 'application/pdf',
        extension: 'pdf',
        size: mockPdfFile.buffer.length,
      });
      mockPrisma.$queryRaw.mockResolvedValueOnce([{ id: 'doc-1', deletedAt: new Date() }]);

      await expect(
        service.replaceDocumentVersion('doc-1', mockPdfFile, schoolAdmin),
      ).rejects.toThrow(NotFoundException);
      expect(mockStorageService.save).not.toHaveBeenCalled();
    });
  });

  describe('listDocumentVersions (#107)', () => {
    const existingDoc = {
      id: 'doc-1',
      spaceId: 'space-1',
      title: 'Operating Systems',
      author: 'Prof. Tanenbaum',
      tags: 'os,systems',
      deletedAt: null,
      createdAt: new Date('2026-10-10T10:00:00Z'),
      updatedAt: new Date('2026-10-10T10:00:00Z'),
      space: { schoolId: 'school-1' },
    };

    const mockVersions = [
      {
        id: 'ver-2',
        documentId: 'doc-1',
        versionNo: 2,
        storageKey: 'spaces/space-1/docs/doc-1/v2.pdf',
        mimeType: 'application/pdf',
        checksum: 'checksum-v2',
        status: 'pending',
        pageCount: 10,
        createdAt: new Date('2026-10-20T10:00:00Z'),
        updatedAt: new Date('2026-10-20T10:00:00Z'),
      },
      {
        id: 'ver-1',
        documentId: 'doc-1',
        versionNo: 1,
        storageKey: 'spaces/space-1/docs/doc-1/v1.pdf',
        mimeType: 'application/pdf',
        checksum: 'checksum-v1',
        status: 'indexed',
        pageCount: 10,
        createdAt: new Date('2026-10-10T10:00:00Z'),
        updatedAt: new Date('2026-10-10T10:00:00Z'),
      },
    ];

    it('lists versions ordered newest first with size, uploader, checksum, status, and isCurrent', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce(existingDoc);
      mockPrisma.documentVersion.findMany.mockResolvedValueOnce(mockVersions);

      mockStorageService.getMetadata
        .mockResolvedValueOnce({ size: 2048 })
        .mockResolvedValueOnce({ size: 1024 });

      mockPrisma.auditEvent.findMany.mockResolvedValueOnce([
        {
          actorId: 'usr-admin',
          details: { versionId: 'ver-2', versionNo: 2 },
          createdAt: new Date('2026-10-20T10:00:00Z'),
        },
        {
          actorId: 'usr-prof',
          details: { versionId: 'ver-1', versionNo: 1 },
          createdAt: new Date('2026-10-10T10:00:00Z'),
        },
      ]);

      mockPrisma.user.findMany.mockResolvedValueOnce([
        { id: 'usr-admin', fullName: 'Admin Alice', email: 'admin@school1.edu' },
        { id: 'usr-prof', fullName: 'Prof Bob', email: 'prof@school1.edu' },
      ]);

      const result = await service.listDocumentVersions('doc-1', schoolAdmin);

      expect(mockPrisma.documentVersion.findMany).toHaveBeenCalledWith({
        where: { documentId: 'doc-1' },
        orderBy: { versionNo: 'desc' },
      });

      expect(result).toHaveLength(2);

      // Newest version first (v2)
      expect(result[0].versionNumber).toBe(2);
      expect(result[0].versionNo).toBe(2);
      expect(result[0].isCurrent).toBe(true);
      expect(result[0].size).toBe(2048);
      expect(result[0].checksum).toBe('checksum-v2');
      expect(result[0].status).toBe('pending');
      expect(result[0].uploader).toEqual({
        id: 'usr-admin',
        name: 'Admin Alice',
        email: 'admin@school1.edu',
      });

      // Older version (v1)
      expect(result[1].versionNumber).toBe(1);
      expect(result[1].versionNo).toBe(1);
      expect(result[1].isCurrent).toBe(false);
      expect(result[1].size).toBe(1024);
      expect(result[1].checksum).toBe('checksum-v1');
      expect(result[1].status).toBe('indexed');
      expect(result[1].uploader).toEqual({
        id: 'usr-prof',
        name: 'Prof Bob',
        email: 'prof@school1.edu',
      });
    });

    it('returns empty array if document has no versions', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce(existingDoc);
      mockPrisma.documentVersion.findMany.mockResolvedValueOnce([]);

      const result = await service.listDocumentVersions('doc-1', schoolAdmin);

      expect(result).toEqual([]);
    });

    it('throws NotFoundException if document does not exist', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce(null);

      await expect(service.listDocumentVersions('nonexistent-doc', schoolAdmin)).rejects.toThrow(
        NotFoundException,
      );
    });

    it('throws NotFoundException if document is soft-deleted', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce(null); // a deleted document is excluded by the ACTIVE_DOCUMENT filter

      await expect(service.listDocumentVersions('doc-1', schoolAdmin)).rejects.toThrow(
        NotFoundException,
      );
    });

    it('throws ForbiddenException if mobile student user tries to list versions', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce(existingDoc);

      await expect(service.listDocumentVersions('doc-1', studentUser)).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('throws ForbiddenException if user lacks documents:update in the space school', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce(existingDoc);

      await expect(service.listDocumentVersions('doc-1', otherSchoolUser)).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('allows platform admin to list versions for any document', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce(existingDoc);
      mockPrisma.documentVersion.findMany.mockResolvedValueOnce([mockVersions[0]]);
      mockStorageService.getMetadata.mockResolvedValueOnce({ size: 5000 });
      mockPrisma.auditEvent.findMany.mockResolvedValueOnce([]);

      const result = await service.listDocumentVersions('doc-1', platformAdmin);

      expect(result).toHaveLength(1);
      expect(result[0].versionNo).toBe(2);
      expect(result[0].isCurrent).toBe(true);
      expect(result[0].size).toBe(5000);
      expect(result[0].uploader).toBeNull();
    });

    it('handles missing storage metadata gracefully by defaulting size to 0', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce(existingDoc);
      mockPrisma.documentVersion.findMany.mockResolvedValueOnce([mockVersions[0]]);
      mockStorageService.getMetadata.mockRejectedValueOnce(new Error('ENOENT file not found'));
      mockPrisma.auditEvent.findMany.mockResolvedValueOnce([]);

      const result = await service.listDocumentVersions('doc-1', schoolAdmin);

      expect(result).toHaveLength(1);
      expect(result[0].size).toBe(0);
    });

    it('handles versions without audit event uploader gracefully by setting uploader to null', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce(existingDoc);
      mockPrisma.documentVersion.findMany.mockResolvedValueOnce([mockVersions[0]]);
      mockStorageService.getMetadata.mockResolvedValueOnce({ size: 100 });
      mockPrisma.auditEvent.findMany.mockResolvedValueOnce([]);

      const result = await service.listDocumentVersions('doc-1', schoolAdmin);

      expect(result).toHaveLength(1);
      expect(result[0].uploader).toBeNull();
    });
  });

  describe('getOfflineEstimate (#287)', () => {
    const where = () => mockPrisma.document.findMany.mock.calls[0][0].where;
    const reader = {
      ...studentUser,
      assignments: [{ ...studentUser.assignments[0], permissions: ['documents:read'] }],
      permissions: ['documents:read'],
    };
    const row = (id: string, spaceId: string, spaceName: string, key: string) => ({
      id,
      spaceId,
      title: `Doc ${id}`,
      space: { name: spaceName },
      versions: [{ id: `v-${id}`, versionNo: 2, mimeType: 'application/pdf', storageKey: key }],
    });

    beforeEach(() => {
      mockPrisma.document.findMany.mockResolvedValue([]);
    });

    it('uses the visibility of the document list and asks for an available version', async () => {
      await service.getOfflineEstimate(reader);
      const conditions = where().AND;
      expect(conditions).toContainEqual({ deletedAt: null, space: { deletedAt: null } });
      expect(conditions).toContainEqual({ space: { deletedAt: null, schoolId: { in: ['school-1'] } } });
      expect(conditions.find((c: any) => c.OR)).toBeDefined();
      expect(conditions).toContainEqual({ versions: { some: { status: 'available' } } });
    });

    it('measures each latest available version in storage and totals per space', async () => {
      mockPrisma.document.findMany.mockResolvedValue([
        row('d1', 'sp-1', 'Maths', 'k1'),
        row('d2', 'sp-1', 'Maths', 'k2'),
        row('d3', 'sp-2', 'Art', 'k3'),
      ]);
      mockStorageService.getMetadata.mockImplementation(async (key: string) => ({ size: { k1: 100, k2: 250, k3: 7 }[key] }));
      const res = await service.getOfflineEstimate(platformAdmin);
      expect(res.spaces).toEqual([
        { spaceId: 'sp-2', spaceName: 'Art', documentCount: 1, totalBytes: 7, unknownSizeCount: 0, viewableCount: 1, viewableBytes: 7, viewableUnknownSizeCount: 0 },
        { spaceId: 'sp-1', spaceName: 'Maths', documentCount: 2, totalBytes: 350, unknownSizeCount: 0, viewableCount: 2, viewableBytes: 350, viewableUnknownSizeCount: 0 },
      ]);
      expect(res.documents).toEqual([]);
      expect(res.truncated).toBe(false);
    });

    it('returns the documents of the requested space only, with their version to download', async () => {
      mockPrisma.document.findMany.mockResolvedValue([row('d1', 'sp-1', 'Maths', 'k1'), row('d3', 'sp-2', 'Art', 'k3')]);
      const res = await service.getOfflineEstimate(platformAdmin, { spaceId: 'sp-1' });
      expect(res.documents).toEqual([
        { documentId: 'd1', spaceId: 'sp-1', spaceName: 'Maths', title: 'Doc d1', versionId: 'v-d1', versionNo: 2, mimeType: 'application/pdf', sizeBytes: 1000 },
      ]);
      expect(res.spaces).toHaveLength(2);
    });

    it('reports a file that cannot be measured as unknown instead of failing', async () => {
      mockPrisma.document.findMany.mockResolvedValue([row('d1', 'sp-1', 'Maths', 'k1'), row('d2', 'sp-1', 'Maths', 'gone')]);
      mockStorageService.getMetadata.mockImplementation(async (key: string) => {
        if (key === 'gone') throw new Error('File not found in storage');
        return { size: 40 };
      });
      const res = await service.getOfflineEstimate(platformAdmin, { spaceId: 'sp-1' });
      expect(res.spaces[0]).toMatchObject({ documentCount: 2, totalBytes: 40, unknownSizeCount: 1 });
      expect(res.documents.map((d) => d.sizeBytes)).toEqual([40, null]);
    });

    it('measures at most 1000 documents and says so', async () => {
      mockPrisma.document.findMany.mockResolvedValue(Array.from({ length: 1001 }, (_, i) => row(`d${i}`, 'sp-1', 'Maths', `k${i}`)));
      const res = await service.getOfflineEstimate(platformAdmin);
      expect(res.truncated).toBe(true);
      expect(res.spaces[0].documentCount).toBe(1000);
      expect(mockPrisma.document.findMany.mock.calls[0][0].take).toBe(1001);
    });

    it('queries the requested space directly when the overall school estimate is truncated', async () => {
      mockPrisma.document.findMany
        .mockResolvedValueOnce(Array.from({ length: 1001 }, (_, i) => row(`x${i}`, 'sp-other', 'Other', `kx${i}`)))
        .mockResolvedValueOnce([row('s1', 'sp-1', 'Maths', 'k1')]);
      const res = await service.getOfflineEstimate(platformAdmin, { spaceId: 'sp-1' });
      expect(res.truncated).toBe(true);
      expect(mockPrisma.document.findMany).toHaveBeenCalledTimes(2);
      expect(mockPrisma.document.findMany.mock.calls[1][0].where.AND).toContainEqual({ spaceId: 'sp-1' });
      expect(res.documents).toEqual([
        { documentId: 's1', spaceId: 'sp-1', spaceName: 'Maths', title: 'Doc s1', versionId: 'v-s1', versionNo: 2, mimeType: 'application/pdf', sizeBytes: 1000 },
      ]);
    });
  });

  describe('findAllDocuments (#111)', () => {
    const where = () => mockPrisma.document.findMany.mock.calls[0][0].where;
    const reader = {
      ...studentUser,
      assignments: [{ ...studentUser.assignments[0], permissions: ['documents:read'] }],
      permissions: ['documents:read'],
    };

    beforeEach(() => {
      mockPrisma.document.count.mockResolvedValue(0);
      mockPrisma.document.findMany.mockResolvedValue([]);
    });

    it('a platform admin gets every live document, with its current version', async () => {
      await service.findAllDocuments(platformAdmin);
      expect(where()).toEqual({ AND: [{ deletedAt: null, space: { deletedAt: null } }] });
      expect(mockPrisma.document.findMany.mock.calls[0][0]).toMatchObject({
        include: { currentVersion: true },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      });
    });

    it('a reader gets only documents published to them with an available version', async () => {
      await service.findAllDocuments(reader);
      const visible = where().AND.find((c: any) => c.OR);
      expect(visible.OR).toEqual([
        expect.objectContaining({ access: expect.anything(), versions: { some: { status: 'available' } } }),
      ]);
      expect(where().AND).toContainEqual({ space: { deletedAt: null, schoolId: { in: ['school-1'] } } });
    });

    it('a document manager also gets every document of their school, any status', async () => {
      await service.findAllDocuments(schoolAdmin);
      const visible = where().AND.find((c: any) => c.OR);
      expect(visible.OR[0]).toEqual({ space: { schoolId: { in: ['school-1'] } } });
    });

    it('combines every filter with AND', async () => {
      await service.findAllDocuments(platformAdmin, {
        spaceId: 'space-9',
        q: 'algebra',
        tags: ['math', 'exam'],
        status: ['available'],
        type: 'pdf',
      });
      expect(where().AND).toEqual([
        { deletedAt: null, space: { deletedAt: null } },
        { spaceId: 'space-9' },
        { title: { contains: 'algebra' } },
        expect.objectContaining({ OR: expect.arrayContaining([{ tags: 'math' }]) }),
        expect.objectContaining({ OR: expect.arrayContaining([{ tags: 'exam' }]) }),
        { currentVersion: { status: 'available', mimeType: { in: ['application/pdf'] } } },
      ]);
    });

    it('returns the current version of each document', async () => {
      const now = new Date();
      mockPrisma.document.count.mockResolvedValue(1);
      mockPrisma.document.findMany.mockResolvedValue([
        {
          id: 'doc-1',
          spaceId: 'space-1',
          title: 'Notes',
          author: '',
          tags: '',
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
          space: { schoolId: 'school-1' },
          versions: [],
          currentVersion: { id: 'v1', documentId: 'doc-1', versionNo: 3, storageKey: 'k', mimeType: 'application/pdf', checksum: 'c', status: 'available', pageCount: 2, createdAt: now, updatedAt: now },
        },
      ]);
      const res = await service.findAllDocuments(platformAdmin);
      expect(res.data[0].currentVersion).toMatchObject({ versionNo: 3, status: 'available', mimeType: 'application/pdf' });
    });

    describe('processing states (#112)', () => {
      const now = new Date();
      const version = (id: string, versionNo: number, status: string, statusError: string | null = null) => ({
        id, documentId: 'doc-1', versionNo, storageKey: 'k', mimeType: 'application/pdf', checksum: 'c',
        status, statusError, statusChangedAt: now, pageCount: 1, createdAt: now, updatedAt: now,
      });
      const doc = { id: 'doc-1', spaceId: 'space-1', title: 'T', author: '', tags: '', createdAt: now, updatedAt: now, deletedAt: null, currentVersionId: 'v3', space: { schoolId: 'school-1' } };

      beforeEach(() => {
        mockPrisma.document.count.mockResolvedValue(1);
        mockPrisma.document.findMany.mockResolvedValue([
          { ...doc, currentVersion: version('v3', 3, 'error', 'OCR failed'), versions: [version('v2', 2, 'available')] },
        ]);
      });

      it('a manager sees the current version, its status and failure reason', async () => {
        const res = await service.findAllDocuments(schoolAdmin);
        expect(res.data[0].currentVersion).toMatchObject({ id: 'v3', status: 'error', statusError: 'OCR failed' });
        expect(mockPrisma.documentVersion.findMany).not.toHaveBeenCalled();
      });

      it('a reader sees the latest available version instead, without any failure reason', async () => {
        const res = await service.findAllDocuments(reader);
        // Read in the same query as the documents: only the latest available version of each.
        expect(mockPrisma.document.findMany.mock.calls[0][0].include.versions).toEqual({
          where: { status: 'available' },
          orderBy: { versionNo: 'desc' },
          take: 1,
        });
        expect(mockPrisma.documentVersion.findMany).not.toHaveBeenCalled();
        expect(res.data[0].currentVersion).toMatchObject({ id: 'v2', status: 'available' });
        // As sent over HTTP: no failure reason, no internal space field.
        const sent = JSON.parse(JSON.stringify(res.data[0]));
        expect(sent.currentVersion).not.toHaveProperty('statusError');
        expect(sent).not.toHaveProperty('space');
        expect(sent).not.toHaveProperty('versions');
      });
    });
  });

  describe('getProcessingStatus (#112)', () => {
    const now = new Date();

    it('returns the current version status, its reason and its processing jobs, for managers', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce({ id: 'doc-1', deletedAt: null, currentVersionId: 'v2', space: { schoolId: 'school-1' } });
      mockPrisma.documentVersion.findUnique = vi.fn().mockResolvedValueOnce({
        id: 'v2', versionNo: 2, status: 'error', statusError: 'Indexing timed out', statusChangedAt: now,
      });
      mockPrisma.processingJob.findMany = vi.fn().mockResolvedValueOnce([
        { id: 'j1', versionId: 'v2', step: 'indexing', status: 'failed', error: 'Indexing timed out', durationMs: 900, ocrConfidence: 1, pageCount: 3, chunkCount: 0, createdAt: now, updatedAt: now },
      ]);

      const res = await service.getProcessingStatus('doc-1', schoolAdmin);
      expect(res).toMatchObject({
        documentId: 'doc-1',
        currentVersion: { id: 'v2', versionNo: 2, status: 'error', statusError: 'Indexing timed out', statusChangedAt: now },
        steps: [expect.objectContaining({ step: 'indexing', status: 'failed', error: 'Indexing timed out' })],
      });
      expect(mockPrisma.processingJob.findMany).toHaveBeenCalledWith({ where: { versionId: 'v2' }, orderBy: { createdAt: 'asc' } });
    });

    it('answers null for a document registered without a file', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce({ id: 'doc-1', deletedAt: null, currentVersionId: null, space: { schoolId: 'school-1' } });
      expect(await service.getProcessingStatus('doc-1', platformAdmin)).toMatchObject({ currentVersion: null, steps: [] });
    });

    it('is refused to readers who do not manage documents', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce({ id: 'doc-1', deletedAt: null, currentVersionId: 'v1', space: { schoolId: 'school-1' } });
      await expect(service.getProcessingStatus('doc-1', studentUser)).rejects.toThrow(ForbiddenException);
    });
  });

  describe('deleteDocument (#108)', () => {
    const existingDoc = {
      id: 'doc-1',
      spaceId: 'space-1',
      title: 'Operating Systems',
      author: 'Prof. Tanenbaum',
      tags: 'os,systems',
      deletedAt: null,
      createdAt: new Date('2026-10-10T10:00:00Z'),
      updatedAt: new Date('2026-10-10T10:00:00Z'),
      space: { schoolId: 'school-1' },
    };

    it('successfully soft-deletes a document and records an immutable audit event', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce(existingDoc);
      mockPrisma.documentVersion.count.mockResolvedValueOnce(3);
      mockPrisma.document.update.mockResolvedValueOnce({
        ...existingDoc,
        deletedAt: new Date(),
      });

      const result = await service.deleteDocument('doc-1', schoolAdmin, { ip: '127.0.0.1' });

      expect(mockPrisma.document.update).toHaveBeenCalledWith({
        where: { id: 'doc-1' },
        data: { deletedAt: expect.any(Date) },
      });

      expect(mockAudit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          category: 'documents',
          action: 'document_deleted',
          entity: { type: 'document', id: 'doc-1' },
          details: expect.objectContaining({
            spaceId: 'space-1',
            schoolId: 'school-1',
            title: 'Operating Systems',
            versionsCount: 3,
          }),
        }),
        expect.anything(),
      );

      expect(mockOutbox.recordLifecycleEvent).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          eventType: 'document.deleted',
          schoolId: 'school-1',
          spaceId: 'space-1',
          documentId: 'doc-1',
          versionId: 'ver-1',
          versionNo: 1,
        }),
      );

      expect(result).toEqual({
        success: true,
        id: 'doc-1',
        message: 'Document successfully soft-deleted',
      });
    });

    it('throws NotFoundException if document does not exist', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce(null);

      await expect(service.deleteDocument('nonexistent-doc', schoolAdmin)).rejects.toThrow(
        NotFoundException,
      );
    });

    it('throws NotFoundException if document is already soft-deleted', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce(null); // a deleted document is excluded by the ACTIVE_DOCUMENT filter

      await expect(service.deleteDocument('doc-1', schoolAdmin)).rejects.toThrow(
        NotFoundException,
      );
    });

    it('throws ForbiddenException if mobile student user attempts deletion', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce(existingDoc);

      await expect(service.deleteDocument('doc-1', studentUser)).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('throws ForbiddenException if user lacks documents:delete in the space school', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce(existingDoc);

      await expect(service.deleteDocument('doc-1', otherSchoolUser)).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('allows platform admin to delete document across any school', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce(existingDoc);
      mockPrisma.documentVersion.count.mockResolvedValueOnce(1);
      mockPrisma.document.update.mockResolvedValueOnce({
        ...existingDoc,
        deletedAt: new Date(),
      });

      const result = await service.deleteDocument('doc-1', platformAdmin);

      expect(result.success).toBe(true);
      expect(mockPrisma.document.update).toHaveBeenCalledWith({
        where: { id: 'doc-1' },
        data: { deletedAt: expect.any(Date) },
      });
    });

    it('findAllDocuments excludes soft-deleted documents by filtering deletedAt: null', async () => {
      mockPrisma.document.count.mockResolvedValueOnce(0);
      mockPrisma.document.findMany.mockResolvedValueOnce([]);

      await service.findAllDocuments(schoolAdmin);

      expect(mockPrisma.document.findMany.mock.calls[0][0].where.AND).toContainEqual({
        deletedAt: null,
        space: { deletedAt: null },
      });
    });
  });

  describe('Document-Management Permission Scoping (#88)', () => {
    const staffWithDocManage: AuthenticatedUser = {
      id: 'staff-with-manage-id',
      email: 'staff.manage@school1.edu',
      fullName: 'Staff Content Manager',
      status: 'ACTIVE',
      assignments: [
        {
          role: 'CONTENT_MANAGER',
          scope: 'school',
          schoolId: 'school-1',
          groupId: null,
          permissions: ['documents:manage'],
        },
      ],
      permissions: ['documents:manage'],
      schoolIds: ['school-1'],
      isPlatformAdmin: false,
      role: 'CONTENT_MANAGER',
      schoolId: 'school-1',
      sessionId: 'session-cm-1',
    };

    const staffWithoutDocManage: AuthenticatedUser = {
      id: 'staff-without-manage-id',
      email: 'staff.regular@school1.edu',
      fullName: 'Regular Staff',
      status: 'ACTIVE',
      assignments: [
        {
          role: 'STAFF',
          scope: 'school',
          schoolId: 'school-1',
          groupId: null,
          permissions: ['spaces:read', 'documents:read'],
        },
      ],
      permissions: ['spaces:read', 'documents:read'],
      schoolIds: ['school-1'],
      isPlatformAdmin: false,
      role: 'STAFF',
      schoolId: 'school-1',
      sessionId: 'session-staff-1',
    };

    const existingDoc = {
      id: 'doc-1',
      spaceId: 'space-1',
      title: 'Operating Systems',
      author: 'Prof. Tanenbaum',
      tags: 'cs,os',
      createdAt: new Date('2026-09-01T08:00:00.000Z'),
      updatedAt: new Date('2026-09-01T08:00:00.000Z'),
      deletedAt: null,
      space: { schoolId: 'school-1' },
      versions: [],
    };

    it('allows a staff member with documents:manage to manage spaces in their school', async () => {
      mockPrisma.space.create.mockResolvedValueOnce({
        id: 'new-space-id',
        schoolId: 'school-1',
        name: 'Math Department',
        description: null,
        language: 'en',
        privacy: 'public',
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      const result = await service.createSpace(
        { schoolId: 'school-1', name: 'Math Department' },
        staffWithDocManage,
      );
      expect(result).toBeDefined();
      expect(result.id).toBe('new-space-id');
    });

    it('denies staff with documents:manage creating spaces in another school (403)', async () => {
      await expect(
        service.createSpace(
          { schoolId: 'other-school-99', name: 'Other Space' },
          staffWithDocManage,
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('denies staff without documents:manage creating spaces in their school (403)', async () => {
      await expect(
        service.createSpace(
          { schoolId: 'school-1', name: 'Unauthorized Space' },
          staffWithoutDocManage,
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('allows staff with documents:manage to delete a document in their school', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce(existingDoc);
      mockPrisma.documentVersion.count.mockResolvedValueOnce(1);
      mockPrisma.document.update.mockResolvedValueOnce({
        ...existingDoc,
        deletedAt: new Date(),
      });

      const result = await service.deleteDocument('doc-1', staffWithDocManage);
      expect(result.success).toBe(true);
    });

    it('denies staff with documents:manage deleting a document in another school (403)', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce({
        ...existingDoc,
        space: { schoolId: 'school-2' },
      });

      await expect(
        service.deleteDocument('doc-1', staffWithDocManage),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('denies staff without documents:manage deleting a document in their school (403)', async () => {
      mockPrisma.document.findFirst.mockResolvedValueOnce(existingDoc);

      await expect(
        service.deleteDocument('doc-1', staffWithoutDocManage),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });
});
