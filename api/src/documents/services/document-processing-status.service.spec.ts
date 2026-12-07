import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DocumentProcessingStatusService } from './document-processing-status.service.js';

describe('DocumentProcessingStatusService (#112, #235)', () => {
  let service: DocumentProcessingStatusService;
  let mockTx: any;
  let mockPrisma: any;

  beforeEach(() => {
    mockTx = {
      $queryRaw: vi.fn(),
      documentVersion: {
        findUniqueOrThrow: vi.fn(),
        update: vi.fn().mockResolvedValue({}),
        count: vi.fn().mockResolvedValue(0),
      },
      processingJob: {
        findFirst: vi.fn(),
        update: vi.fn().mockResolvedValue({}),
      },
      document: {
        findUnique: vi.fn().mockResolvedValue(null),
      },
      syncChange: {
        createMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
    };
    mockPrisma = {
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(mockTx)),
    };
    service = new DocumentProcessingStatusService(mockPrisma);
  });

  it('persists stage transition, durationMs, ocrConfidence, pageCount, and chunkCount', async () => {
    mockTx.$queryRaw.mockResolvedValueOnce([{ status: 'segmentation' }]);
    mockTx.documentVersion.findUniqueOrThrow.mockResolvedValueOnce({
      documentId: 'doc-1',
      statusError: null,
      statusChangedAt: new Date('2026-12-07T00:00:00Z'),
    });
    mockTx.processingJob.findFirst.mockResolvedValueOnce({
      id: 'job-1',
      versionId: 'ver-1',
      startedAt: new Date('2026-12-07T00:00:00Z'),
    });

    const result = await service.setStatus('ver-1', 'indexing', undefined, {
      expectedDocumentId: 'doc-1',
      durationMs: 412.6,
      ocrConfidence: 0.94,
      pageCount: 7,
      chunkCount: 28,
      requestId: 'req-cb-235',
      jobId: 'rag-job-1',
    });

    expect(result).toMatchObject({
      versionId: 'ver-1',
      documentId: 'doc-1',
      from: 'segmentation',
      status: 'indexing',
      statusError: null,
    });
    expect(mockTx.documentVersion.update).toHaveBeenCalledWith({
      where: { id: 'ver-1' },
      data: expect.objectContaining({
        status: 'indexing',
        statusError: null,
        pageCount: 7,
      }),
    });
    expect(mockTx.processingJob.update).toHaveBeenCalledWith({
      where: { id: 'job-1' },
      data: expect.objectContaining({
        status: 'in_progress',
        step: 'indexing',
        durationMs: 413,
        ocrConfidence: 0.94,
        pageCount: 7,
        chunkCount: 28,
      }),
    });
  });

  it('refreshes telemetry idempotently on repeat non-terminal stage delivery', async () => {
    const changedAt = new Date('2026-12-07T01:00:00Z');
    mockTx.$queryRaw.mockResolvedValueOnce([{ status: 'ocr' }]);
    mockTx.documentVersion.findUniqueOrThrow.mockResolvedValueOnce({
      documentId: 'doc-1',
      statusError: null,
      statusChangedAt: changedAt,
    });
    mockTx.processingJob.findFirst.mockResolvedValueOnce({
      id: 'job-1',
      versionId: 'ver-1',
      startedAt: changedAt,
    });

    const result = await service.setStatus('ver-1', 'ocr', undefined, {
      durationMs: 185,
      ocrConfidence: 0.88,
      pageCount: 4,
    });

    expect(result.status).toBe('ocr');
    expect(result.from).toBe('ocr');
    expect(mockTx.processingJob.update).toHaveBeenCalledWith({
      where: { id: 'job-1' },
      data: expect.objectContaining({
        durationMs: 185,
        ocrConfidence: 0.88,
        pageCount: 4,
      }),
    });
  });

  it('rejects out-of-order transitions, missing versions, error without reason, and mismatched documentId', async () => {
    await expect(service.setStatus('ver-1', 'error', '   ')).rejects.toThrow(BadRequestException);

    mockTx.$queryRaw.mockResolvedValueOnce([]);
    await expect(service.setStatus('ver-missing', 'ocr')).rejects.toThrow(NotFoundException);

    mockTx.$queryRaw.mockResolvedValueOnce([{ status: 'ocr' }]);
    mockTx.documentVersion.findUniqueOrThrow.mockResolvedValueOnce({
      documentId: 'doc-real',
      statusError: null,
      statusChangedAt: new Date(),
    });
    await expect(
      service.setStatus('ver-1', 'segmentation', undefined, { expectedDocumentId: 'doc-other' }),
    ).rejects.toThrow(BadRequestException);

    mockTx.$queryRaw.mockResolvedValueOnce([{ status: 'pending' }]);
    mockTx.documentVersion.findUniqueOrThrow.mockResolvedValueOnce({
      documentId: 'doc-1',
      statusError: null,
      statusChangedAt: new Date(),
    });
    await expect(service.setStatus('ver-1', 'available')).rejects.toThrow(ConflictException);
  });
});
