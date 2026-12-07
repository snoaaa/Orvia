import {
  BadRequestException,
  Controller,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
  Body,
} from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Public } from '../../auth/decorators/auth.decorators.js';
import { RagVersionStatusCallbackDto } from '../dto/index.js';
import { RagCallbackGuard } from '../guards/rag-callback.guard.js';
import { DocumentProcessingStatusService, type StatusChangeResult } from '../services/document-processing-status.service.js';

/**
 * Internal webhook controller invoked exclusively by the RAG worker service (#234, #235, spec §3.1).
 * Protected by RagCallbackGuard (`RAG_BACKEND_CALLBACK_TOKEN`) so user JWT tokens are rejected.
 */
@ApiTags('Internal RAG Callbacks')
@Controller('internal/v1/documents')
@Public()
@UseGuards(RagCallbackGuard)
export class RagInternalCallbacksController {
  constructor(private readonly statuses: DocumentProcessingStatusService) {}

  @Post('versions/:versionId/status')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiHeader({
    name: 'X-Orvia-Contract-Version',
    required: false,
    description: 'Internal contract version identifier (defaults to 1.0)',
  })
  @ApiHeader({
    name: 'X-Request-Id',
    required: false,
    description: 'Correlation request id propagated from the RAG worker',
  })
  @ApiOperation({
    summary: '[INTERNAL] Receive document processing status updates from the RAG worker (#235)',
    description:
      'Authenticated with `RAG_BACKEND_CALLBACK_TOKEN` only (end-user JWTs are rejected). Enforces the valid ' +
      'pipeline transition graph (`pending -> ocr | segmentation -> indexing -> available | error`), stores processing ' +
      'duration, OCR confidence, page count, and chunk count on the processing job, and announces first available versions.',
  })
  @ApiParam({ name: 'versionId', description: 'Document version UUID' })
  @ApiResponse({ status: 200, description: 'Status transition applied or idempotently confirmed' })
  @ApiResponse({ status: 400, description: 'Validation failure, error without reason, or documentId/versionId mismatch' })
  @ApiResponse({ status: 401, description: 'Missing, invalid, user JWT, or outbound service token' })
  @ApiResponse({ status: 404, description: 'Document version not found' })
  @ApiResponse({ status: 409, description: 'Transition violates pipeline ordering' })
  async receiveVersionStatus(
    @Param('versionId', ParseUUIDPipe) versionId: string,
    @Body() dto: RagVersionStatusCallbackDto,
  ): Promise<StatusChangeResult> {
    if (dto.versionId !== versionId) {
      throw new BadRequestException('versionId in request body must match URL parameter');
    }

    return this.statuses.setStatus(versionId, dto.status, dto.reason ?? undefined, {
      expectedDocumentId: dto.documentId,
      durationMs: dto.durationMs,
      ocrConfidence: dto.ocrConfidence,
      pageCount: dto.pageCount,
      chunkCount: dto.chunkCount,
      requestId: dto.requestId,
      jobId: dto.jobId,
    });
  }
}
