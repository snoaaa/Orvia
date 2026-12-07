import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthenticatedUser } from '../../auth/types/authenticated-user.js';
import { DocumentsController } from './documents.controller.js';
import { ValidatedFileEntity } from '../entities/validated-file.entity.js';
import type { UploadedFile } from '../interfaces/index.js';
import type { SpaceIndexingTriggerService } from '../outbox/index.js';
import type { DocumentAccessService } from '../services/document-access.service.js';
import type { DocumentsService } from '../services/documents.service.js';
import { RangeNotSatisfiableException } from '../utils/http-range.util.js';

describe('DocumentsController', () => {
  let controller: DocumentsController;
  let mockDocumentsService: any;
  let mockDocumentAccessService: any;
  let mockSpaceIndexingTrigger: any;

  const mockActor: AuthenticatedUser = {
    id: 'user-1',
    sessionId: 'session-1',
    email: 'user@example.com',
    fullName: 'Test User',
    status: 'ACTIVE',
    assignments: [
      {
        role: 'school_admin',
        scope: 'school',
        schoolId: 'school-1',
        groupId: null,
        permissions: ['documents:create', 'documents:read'],
      },
    ],
    permissions: ['documents:create', 'documents:read'],
    schoolIds: ['school-1'],
    isPlatformAdmin: false,
    role: 'school_admin',
    schoolId: 'school-1',
  };

  beforeEach(() => {
    mockDocumentsService = {
      findAllDocuments: vi.fn(),
      findDocumentById: vi.fn(),
      createDocument: vi.fn(),
      updateDocument: vi.fn(),
      findAllSpaces: vi.fn(),
      createSpace: vi.fn(),
      updateSpace: vi.fn(),
      deleteSpace: vi.fn(),
      findSpaceById: vi.fn(),
      validateUploadedFile: vi.fn(),
      uploadPdf: vi.fn(),
      uploadImage: vi.fn(),
      getDocumentVersionStream: vi.fn(),
      replaceDocumentVersion: vi.fn(),
      listDocumentVersions: vi.fn(),
      deleteDocument: vi.fn(),
      getProcessingStatus: vi.fn(),
      retryDocumentVersion: vi.fn(),
      retryCurrentDocumentVersion: vi.fn(),
      reindexDocumentVersion: vi.fn(),
      reindexCurrentDocumentVersion: vi.fn(),
    };

    mockDocumentAccessService = { listRules: vi.fn(), addRules: vi.fn(), replaceRules: vi.fn(), removeRule: vi.fn() };
    mockSpaceIndexingTrigger = {
      triggerSpace: vi.fn(),
      triggerCollectionReindex: vi.fn(),
      getCollectionReindexStatus: vi.fn(),
      cutoverCollectionReindex: vi.fn(),
      cancelCollectionReindex: vi.fn(),
    };

    controller = new DocumentsController(
      mockDocumentsService as unknown as DocumentsService,
      mockDocumentAccessService as unknown as DocumentAccessService,
      mockSpaceIndexingTrigger as unknown as SpaceIndexingTriggerService,
    );
  });

  describe('validateFile', () => {
    it('delegates file validation to documentsService.validateUploadedFile', async () => {
      const mockFile = {
        buffer: Buffer.from('%PDF-1.4\ncontent'),
        originalname: 'paper.pdf',
        mimetype: 'application/pdf',
      } as UploadedFile;

      const expectedEntity = new ValidatedFileEntity({
        valid: true,
        checksum: 'abc123checksum',
        mimeType: 'application/pdf',
        extension: 'pdf',
        size: 2048,
      });

      mockDocumentsService.validateUploadedFile.mockResolvedValueOnce(expectedEntity);

      const result = await controller.validateFile('space-123', mockFile, mockActor);

      expect(mockDocumentsService.validateUploadedFile).toHaveBeenCalledWith(
        'space-123',
        mockFile,
        mockActor,
      );
      expect(result).toBe(expectedEntity);
      expect(result.valid).toBe(true);
      expect(result.checksum).toBe('abc123checksum');
    });
  });

  describe('getDocuments', () => {
    it('delegates to findAllDocuments', async () => {
      const query = { page: 1, limit: 10 };
      mockDocumentsService.findAllDocuments.mockResolvedValueOnce({
        data: [],
        total: 0,
        page: 1,
        limit: 10,
        totalPages: 1,
      });

      const res = await controller.getDocuments(query, mockActor);
      expect(mockDocumentsService.findAllDocuments).toHaveBeenCalledWith(mockActor, query);
      expect(res.total).toBe(0);
    });
  });

  describe('spaces endpoints (#89)', () => {
    it('delegates getSpaces to documentsService.findAllSpaces', async () => {
      const query = { page: 1, limit: 10 };
      mockDocumentsService.findAllSpaces.mockResolvedValueOnce({
        data: [],
        total: 0,
        page: 1,
        limit: 10,
        totalPages: 1,
      });

      const res = await controller.getSpaces(query, mockActor);
      expect(mockDocumentsService.findAllSpaces).toHaveBeenCalledWith(mockActor, query);
      expect(res.total).toBe(0);
    });

    it('delegates createSpace to documentsService.createSpace with the audit context (#97)', async () => {
      const dto = { name: 'New Space', schoolId: 'school-1' };
      mockDocumentsService.createSpace.mockResolvedValueOnce({ id: 'space-1', name: 'New Space' });
      const mockReq = { ip: '127.0.0.1', header: vi.fn().mockReturnValue(undefined) } as any;

      const res = await controller.createSpace(dto as any, mockReq, mockActor);
      expect(mockDocumentsService.createSpace).toHaveBeenCalledWith(
        dto,
        mockActor,
        expect.objectContaining({ ip: '127.0.0.1' }),
      );
      expect(res.id).toBe('space-1');
    });

    it('delegates updateSpace to documentsService.updateSpace with the audit context (#97)', async () => {
      const dto = { name: 'Renamed', privacy: 'private' as const };
      mockDocumentsService.updateSpace.mockResolvedValueOnce({ id: 'space-1', name: 'Renamed' });
      const mockReq = { ip: '127.0.0.1', header: vi.fn().mockReturnValue(undefined) } as any;

      const res = await controller.updateSpace('space-1', dto, mockReq, mockActor);
      expect(mockDocumentsService.updateSpace).toHaveBeenCalledWith(
        'space-1',
        dto,
        mockActor,
        expect.objectContaining({ ip: '127.0.0.1' }),
      );
      expect(res.name).toBe('Renamed');
    });

    it('delegates deleteSpace to documentsService.deleteSpace with the audit context (#98)', async () => {
      mockDocumentsService.deleteSpace.mockResolvedValueOnce(undefined);
      const mockReq = { ip: '127.0.0.1', header: vi.fn().mockReturnValue(undefined) } as any;

      const res = await controller.deleteSpace('space-1', mockReq, mockActor);
      expect(mockDocumentsService.deleteSpace).toHaveBeenCalledWith(
        'space-1',
        mockActor,
        expect.objectContaining({ ip: '127.0.0.1' }),
      );
      expect(res).toBeUndefined();
    });

    it('delegates getSpaceById to documentsService.findSpaceById', async () => {
      mockDocumentsService.findSpaceById.mockResolvedValueOnce({ id: 'space-1', name: 'New Space' });

      const res = await controller.getSpaceById('space-1', mockActor);
      expect(mockDocumentsService.findSpaceById).toHaveBeenCalledWith('space-1', mockActor);
      expect(res.id).toBe('space-1');
    });

    it('delegates triggerSpaceIndexing to spaceIndexingTriggerService.triggerSpace (#224)', async () => {
      const expected = { triggerId: 'trig-1', spaceId: 'space-1', triggeredCount: 2 };
      mockSpaceIndexingTrigger.triggerSpace.mockResolvedValueOnce(expected);

      const res = await controller.triggerSpaceIndexing('space-1', { scope: 'all' }, mockActor);
      expect(mockSpaceIndexingTrigger.triggerSpace).toHaveBeenCalledWith('space-1', mockActor, { scope: 'all' });
      expect(res).toEqual(expected);
    });
  });

  describe('getDocumentById', () => {
    it('delegates to findDocumentById', async () => {
      mockDocumentsService.findDocumentById.mockResolvedValueOnce({
        id: 'doc-1',
        title: 'Title',
      });

      const res = await controller.getDocumentById('doc-1', mockActor);
      expect(mockDocumentsService.findDocumentById).toHaveBeenCalledWith('doc-1', mockActor);
      expect(res.id).toBe('doc-1');
    });
  });

  describe('updateDocument', () => {
    it('delegates to documentsService.updateDocument with auditContext', async () => {
      const dto = {
        title: 'Updated Operating Systems Notes',
        author: 'Prof. Tanenbaum',
        tags: 'os,systems',
        date: '2026-10-15T09:00:00.000Z',
      };

      const expectedDoc = {
        id: 'doc-1',
        title: 'Updated Operating Systems Notes',
        author: 'Prof. Tanenbaum',
        tags: 'os,systems',
      } as any;

      mockDocumentsService.updateDocument.mockResolvedValueOnce(expectedDoc);

      const mockReq = {
        ip: '127.0.0.1',
        header: vi.fn().mockReturnValue(undefined),
      } as any;

      const res = await controller.updateDocument('doc-1', dto, mockReq, mockActor);

      expect(mockDocumentsService.updateDocument).toHaveBeenCalledWith(
        'doc-1',
        dto,
        mockActor,
        expect.objectContaining({
          ip: '127.0.0.1',
        }),
      );
      expect(res).toBe(expectedDoc);
    });
  });

  describe('getDocumentStatus (#112)', () => {
    it('delegates to getProcessingStatus', async () => {
      const status = { documentId: 'doc-1', currentVersion: null, steps: [] };
      mockDocumentsService.getProcessingStatus.mockResolvedValueOnce(status);
      expect(await controller.getDocumentStatus('doc-1', mockActor)).toBe(status);
      expect(mockDocumentsService.getProcessingStatus).toHaveBeenCalledWith('doc-1', mockActor);
    });
  });

  describe('retry endpoints (#235)', () => {
    it('delegates version retry and document retry to DocumentsService', async () => {
      const expected = {
        documentId: 'doc-1',
        versionId: 'ver-1',
        from: 'error',
        status: 'pending',
        processingJobId: 'job-2',
        outboxEventId: 'evt-1',
      };
      mockDocumentsService.retryDocumentVersion.mockResolvedValueOnce(expected);
      mockDocumentsService.retryCurrentDocumentVersion.mockResolvedValueOnce(expected);

      expect(await controller.retryDocumentVersion('ver-1', mockActor)).toBe(expected);
      expect(mockDocumentsService.retryDocumentVersion).toHaveBeenCalledWith('ver-1', mockActor);

      expect(await controller.retryDocument('doc-1', mockActor)).toBe(expected);
      expect(mockDocumentsService.retryCurrentDocumentVersion).toHaveBeenCalledWith('doc-1', mockActor);
    });

    it('delegates admin reindex endpoints for document, version & collection (#238)', async () => {
      const retryRes = { documentId: 'doc-1', versionId: 'ver-1', status: 'pending' };
      const colRes = { reindexId: 'r-1', scope: 'collection', buildMode: 'blue_green', totalJobs: 3 };
      const statusRes = { reindexId: 'r-1', status: 'completed', progressPercent: 100 };

      mockDocumentsService.reindexDocumentVersion.mockResolvedValueOnce(retryRes);
      mockDocumentsService.reindexCurrentDocumentVersion.mockResolvedValueOnce(retryRes);
      mockSpaceIndexingTrigger.triggerCollectionReindex.mockResolvedValueOnce(colRes);
      mockSpaceIndexingTrigger.getCollectionReindexStatus.mockResolvedValueOnce(statusRes);
      mockSpaceIndexingTrigger.cutoverCollectionReindex.mockResolvedValueOnce(statusRes);
      mockSpaceIndexingTrigger.cancelCollectionReindex.mockResolvedValueOnce(statusRes);

      expect(await controller.reindexDocumentVersion('ver-1', mockActor)).toBe(retryRes);
      expect(await controller.reindexDocument('doc-1', mockActor)).toBe(retryRes);
      expect(await controller.triggerCollectionReindex({ buildMode: 'blue_green' }, mockActor)).toBe(colRes);
      expect(await controller.getCollectionReindexStatus('r-1', mockActor)).toBe(statusRes);
      expect(await controller.cutoverCollectionReindex('r-1', mockActor)).toBe(statusRes);
      expect(await controller.cancelCollectionReindex('r-1', mockActor)).toBe(statusRes);

      // Verify @RequireRole('PLATFORM_ADMIN', 'SCHOOL_ADMIN') metadata blocks staff/students.
      const requiredRoles = Reflect.getMetadata('auth:requiredRoles', DocumentsController.prototype.triggerCollectionReindex);
      expect(requiredRoles).toEqual(['PLATFORM_ADMIN', 'SCHOOL_ADMIN']);
    });
  });

  describe('document access (#109)', () => {
    it('lists the rules through DocumentAccessService', async () => {
      mockDocumentAccessService.listRules.mockResolvedValueOnce([]);
      expect(await controller.listDocumentAccess('doc-1', mockActor)).toEqual([]);
      expect(mockDocumentAccessService.listRules).toHaveBeenCalledWith('doc-1', mockActor);
    });

    it('adds rules with the audit context of the request', async () => {
      const rules = [{ id: 'r1' }];
      mockDocumentAccessService.addRules.mockResolvedValueOnce(rules);
      const dto = { rules: [{ type: 'school' as const, id: 'school-1' }] };
      const req = { ip: '127.0.0.1', header: vi.fn().mockReturnValue(undefined) } as any;

      expect(await controller.addDocumentAccess('doc-1', dto, req, mockActor)).toBe(rules);
      expect(mockDocumentAccessService.addRules).toHaveBeenCalledWith(
        'doc-1',
        dto,
        mockActor,
        expect.objectContaining({ ip: '127.0.0.1' }),
      );
    });
  });

  describe('changing document access (#110)', () => {
    const req = { ip: '127.0.0.1', header: vi.fn().mockReturnValue(undefined) } as any;

    it('replaces the rules with the audit context of the request', async () => {
      mockDocumentAccessService.replaceRules.mockResolvedValueOnce([]);
      const dto = { rules: [] };
      expect(await controller.replaceDocumentAccess('doc-1', dto, req, mockActor)).toEqual([]);
      expect(mockDocumentAccessService.replaceRules).toHaveBeenCalledWith('doc-1', dto, mockActor, expect.objectContaining({ ip: '127.0.0.1' }));
    });

    it('removes one rule and answers nothing', async () => {
      expect(await controller.removeDocumentAccess('doc-1', 'rule-1', req, mockActor)).toBeUndefined();
      expect(mockDocumentAccessService.removeRule).toHaveBeenCalledWith('doc-1', 'rule-1', mockActor, expect.objectContaining({ ip: '127.0.0.1' }));
    });
  });

  describe('deleteDocument', () => {
    it('delegates soft delete to documentsService.deleteDocument with auditContext', async () => {
      const mockResult = {
        success: true,
        id: 'doc-1',
        message: 'Document successfully soft-deleted',
      };
      mockDocumentsService.deleteDocument.mockResolvedValueOnce(mockResult);

      const mockReq = {
        ip: '127.0.0.1',
        header: vi.fn().mockReturnValue(undefined),
      } as any;

      const res = await controller.deleteDocument('doc-1', mockReq, mockActor);

      expect(mockDocumentsService.deleteDocument).toHaveBeenCalledWith(
        'doc-1',
        mockActor,
        expect.objectContaining({
          ip: '127.0.0.1',
        }),
      );
      expect(res).toBe(mockResult);
    });
  });

  describe('uploadPdf', () => {
    it('delegates PDF upload to documentsService.uploadPdf', async () => {
      const mockFile = {
        buffer: Buffer.from('%PDF-1.4\ncontent'),
        originalname: 'lecture.pdf',
        mimetype: 'application/pdf',
      } as UploadedFile;

      const dto = {
        title: 'Lecture 1',
        author: 'Prof',
        tags: 'math',
      };

      const expectedDoc = {
        id: 'doc-123',
        spaceId: 'space-1',
        title: 'Lecture 1',
        currentVersion: {
          versionNo: 1,
          status: 'pending',
        },
      } as any;

      mockDocumentsService.uploadPdf.mockResolvedValueOnce(expectedDoc);

      const mockReq = {
        ip: '127.0.0.1',
        header: vi.fn().mockReturnValue(undefined),
      } as any;

      const result = await controller.uploadPdf('space-1', mockFile, dto, mockActor, mockReq);

      expect(mockDocumentsService.uploadPdf).toHaveBeenCalledWith(
        'space-1',
        mockFile,
        dto,
        mockActor,
        expect.objectContaining({ ip: '127.0.0.1' }),
      );
      expect(result).toBe(expectedDoc);
    });
  });

  describe('uploadImage', () => {
    it('delegates image upload to documentsService.uploadImage', async () => {
      const mockFile = {
        buffer: Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
        originalname: 'whiteboard.jpg',
        mimetype: 'image/jpeg',
      } as UploadedFile;

      const dto = {
        title: 'Whiteboard',
        author: 'Lecturer',
        tags: 'math',
      };

      const expectedDoc = {
        id: 'doc-456',
        spaceId: 'space-1',
        title: 'Whiteboard',
        currentVersion: {
          versionNo: 1,
          status: 'pending',
          mimeType: 'image/jpeg',
        },
      } as any;

      mockDocumentsService.uploadImage.mockResolvedValueOnce(expectedDoc);

      const mockReq = {
        ip: '127.0.0.1',
        header: vi.fn().mockReturnValue(undefined),
      } as any;

      const result = await controller.uploadImage('space-1', mockFile, dto, mockActor, mockReq);

      expect(mockDocumentsService.uploadImage).toHaveBeenCalledWith(
        'space-1',
        mockFile,
        dto,
        mockActor,
        expect.objectContaining({ ip: '127.0.0.1' }),
      );
      expect(result).toBe(expectedDoc);
    });
  });

  describe('replaceDocument and createDocumentVersion', () => {
    it('replaceDocument delegates to documentsService.replaceDocumentVersion', async () => {
      const mockFile = {
        buffer: Buffer.from('%PDF-1.4\nreplacement content'),
        originalname: 'replacement.pdf',
        mimetype: 'application/pdf',
      } as UploadedFile;

      const expectedDoc = {
        id: 'doc-1',
        title: 'Document',
        currentVersion: { versionNo: 2, status: 'pending' },
      } as any;

      mockDocumentsService.replaceDocumentVersion.mockResolvedValueOnce(expectedDoc);

      const mockReq = {
        ip: '127.0.0.1',
        header: vi.fn().mockReturnValue(undefined),
      } as any;

      const res = await controller.replaceDocument('doc-1', mockFile, mockReq, mockActor);

      expect(mockDocumentsService.replaceDocumentVersion).toHaveBeenCalledWith(
        'doc-1',
        mockFile,
        mockActor,
        expect.objectContaining({ ip: '127.0.0.1' }),
      );
      expect(res).toBe(expectedDoc);
    });

    it('createDocumentVersion is an alias and delegates to replaceDocumentVersion', async () => {
      const mockFile = {
        buffer: Buffer.from('%PDF-1.4\ncontent'),
        originalname: 'v2.pdf',
        mimetype: 'application/pdf',
      } as UploadedFile;

      const expectedDoc = {
        id: 'doc-1',
        title: 'Document',
        currentVersion: { versionNo: 2, status: 'pending' },
      } as any;

      mockDocumentsService.replaceDocumentVersion.mockResolvedValueOnce(expectedDoc);

      const mockReq = {
        ip: '127.0.0.1',
        header: vi.fn().mockReturnValue(undefined),
      } as any;

      const res = await controller.createDocumentVersion('doc-1', mockFile, mockReq, mockActor);

      expect(mockDocumentsService.replaceDocumentVersion).toHaveBeenCalledWith(
        'doc-1',
        mockFile,
        mockActor,
        expect.objectContaining({ ip: '127.0.0.1' }),
      );
      expect(res).toBe(expectedDoc);
    });
  });

  describe('listDocumentVersions', () => {
    it('delegates to documentsService.listDocumentVersions', async () => {
      const mockVersions = [
        {
          id: 'ver-2',
          documentId: 'doc-1',
          versionNumber: 2,
          versionNo: 2,
          date: new Date('2026-10-20T10:00:00Z'),
          createdAt: new Date('2026-10-20T10:00:00Z'),
          uploader: { id: 'usr-1', name: 'Admin', email: 'admin@school.org' },
          size: 2048,
          checksum: 'abc2',
          status: 'pending',
          mimeType: 'application/pdf',
          storageKey: 'spaces/space-1/docs/doc-1/v2.pdf',
          pageCount: 0,
          isCurrent: true,
        },
        {
          id: 'ver-1',
          documentId: 'doc-1',
          versionNumber: 1,
          versionNo: 1,
          date: new Date('2026-10-10T10:00:00Z'),
          createdAt: new Date('2026-10-10T10:00:00Z'),
          uploader: { id: 'usr-1', name: 'Admin', email: 'admin@school.org' },
          size: 1024,
          checksum: 'abc1',
          status: 'indexed',
          mimeType: 'application/pdf',
          storageKey: 'spaces/space-1/docs/doc-1/v1.pdf',
          pageCount: 5,
          isCurrent: false,
        },
      ];

      mockDocumentsService.listDocumentVersions.mockResolvedValueOnce(mockVersions);

      const result = await controller.listDocumentVersions('doc-1', mockActor);

      expect(mockDocumentsService.listDocumentVersions).toHaveBeenCalledWith('doc-1', mockActor);
      expect(result).toBe(mockVersions);
    });
  });

  describe('download and stream endpoints', () => {
    const createMockResponse = () => {
      const res: any = {
        statusCode: 200,
        headers: {} as Record<string, string>,
        status: vi.fn().mockImplementation((code) => {
          res.statusCode = code;
          return res;
        }),
        setHeader: vi.fn().mockImplementation((k, v) => {
          res.headers[k] = v;
          return res;
        }),
        json: vi.fn().mockImplementation((body) => {
          res.body = body;
          return res;
        }),
        on: vi.fn(),
      };
      return res;
    };

    const mockStream = {
      pipe: vi.fn(),
      destroy: vi.fn(),
      on: vi.fn(),
    } as any;

    it('downloadCurrentDocument streams with attachment disposition', async () => {
      const res = createMockResponse();
      const req = { headers: {} } as any;

      mockDocumentsService.getDocumentVersionStream.mockResolvedValueOnce({
        stream: mockStream,
        statusCode: 200,
        headers: {
          'Content-Type': 'application/pdf',
          'Content-Length': 1000,
          'Content-Disposition': 'attachment; filename="doc.pdf"',
        },
      });

      await controller.downloadCurrentDocument('doc-1', undefined, req, res, mockActor);

      expect(mockDocumentsService.getDocumentVersionStream).toHaveBeenCalledWith({
        documentId: 'doc-1',
        versionRef: 'latest',
        actor: mockActor,
        rangeHeader: undefined,
        disposition: 'attachment',
      });
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'application/pdf');
      expect(mockStream.pipe).toHaveBeenCalledWith(res);
    });

    it('streamCurrentDocument streams with inline disposition', async () => {
      const res = createMockResponse();
      const req = { headers: { range: 'bytes=0-499' } } as any;

      mockDocumentsService.getDocumentVersionStream.mockResolvedValueOnce({
        stream: mockStream,
        statusCode: 206,
        headers: {
          'Content-Type': 'application/pdf',
          'Content-Length': 500,
          'Content-Range': 'bytes 0-499/1000',
          'Content-Disposition': 'inline; filename="doc.pdf"',
        },
      });

      await controller.streamCurrentDocument('doc-1', req, res, mockActor);

      expect(mockDocumentsService.getDocumentVersionStream).toHaveBeenCalledWith({
        documentId: 'doc-1',
        versionRef: 'latest',
        actor: mockActor,
        rangeHeader: 'bytes=0-499',
        disposition: 'inline',
      });
      expect(res.status).toHaveBeenCalledWith(206);
      expect(res.setHeader).toHaveBeenCalledWith('Content-Range', 'bytes 0-499/1000');
    });

    it('downloadDocumentVersion streams specific version with attachment', async () => {
      const res = createMockResponse();
      const req = { headers: {} } as any;

      mockDocumentsService.getDocumentVersionStream.mockResolvedValueOnce({
        stream: mockStream,
        statusCode: 200,
        headers: {
          'Content-Type': 'application/pdf',
          'Content-Length': 800,
          'Content-Disposition': 'attachment; filename="doc.pdf"',
        },
      });

      await controller.downloadDocumentVersion('doc-1', '2', undefined, req, res, mockActor);

      expect(mockDocumentsService.getDocumentVersionStream).toHaveBeenCalledWith({
        documentId: 'doc-1',
        versionRef: '2',
        actor: mockActor,
        rangeHeader: undefined,
        disposition: 'attachment',
      });
    });

    it('streamDocumentVersion streams specific version with inline disposition', async () => {
      const res = createMockResponse();
      const req = { headers: {} } as any;

      mockDocumentsService.getDocumentVersionStream.mockResolvedValueOnce({
        stream: mockStream,
        statusCode: 200,
        headers: {
          'Content-Type': 'application/pdf',
          'Content-Disposition': 'inline; filename="doc.pdf"',
        },
      });

      await controller.streamDocumentVersion('doc-1', 'ver-uuid-123', req, res, mockActor);

      expect(mockDocumentsService.getDocumentVersionStream).toHaveBeenCalledWith({
        documentId: 'doc-1',
        versionRef: 'ver-uuid-123',
        actor: mockActor,
        rangeHeader: undefined,
        disposition: 'inline',
      });
    });

    it('catches RangeNotSatisfiableException and returns 416 with Content-Range header', async () => {
      const res = createMockResponse();
      const req = { headers: { range: 'bytes=9999-' } } as any;

      mockDocumentsService.getDocumentVersionStream.mockRejectedValueOnce(
        new RangeNotSatisfiableException(1000),
      );

      await controller.streamDocumentVersion('doc-1', '1', req, res, mockActor);

      expect(res.setHeader).toHaveBeenCalledWith('Content-Range', 'bytes */1000');
      expect(res.status).toHaveBeenCalledWith(416);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 416,
          message: 'Requested range not satisfiable',
        }),
      );
    });
  });
});
