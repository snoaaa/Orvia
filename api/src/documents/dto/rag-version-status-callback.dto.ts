import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { DOCUMENT_STATUSES, type DocumentStatus } from '../utils/document-filters.util.js';

/** Internal RAG -> Backend document version status callback contract (#234, #235). */
export class RagVersionStatusCallbackDto {
  @ApiProperty({ example: '1.0', description: 'Shared internal contract version identifier' })
  @IsString()
  @IsIn(['1.0'])
  contractVersion: string;

  @ApiPropertyOptional({ example: 'req-01928374', nullable: true, description: 'Correlation request id' })
  @IsOptional()
  @IsString()
  @MaxLength(128)
  requestId?: string | null;

  @ApiProperty({ example: 'a1b2c3d4-0000-4000-8000-000000000001', description: 'RAG indexing job id' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  jobId: string;

  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174010', description: 'Document UUID' })
  @IsUUID()
  documentId: string;

  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174012', description: 'Document version UUID' })
  @IsUUID()
  versionId: string;

  @ApiProperty({ enum: DOCUMENT_STATUSES, example: 'indexing', description: 'New processing status (§3.1)' })
  @IsIn(DOCUMENT_STATUSES)
  status: DocumentStatus;

  @ApiPropertyOptional({ example: 420.5, minimum: 0, nullable: true, description: 'Cumulative duration in ms' })
  @IsOptional()
  @IsNumber()
  @Min(0)
  durationMs?: number | null;

  @ApiPropertyOptional({ example: 12, minimum: 0, nullable: true, description: 'Extracted page count' })
  @IsOptional()
  @IsInt()
  @Min(0)
  pageCount?: number | null;

  @ApiPropertyOptional({ example: 38, minimum: 0, nullable: true, description: 'Generated chunk count' })
  @IsOptional()
  @IsInt()
  @Min(0)
  chunkCount?: number | null;

  @ApiPropertyOptional({
    example: 0.94,
    minimum: 0,
    maximum: 1,
    nullable: true,
    description: 'Mean OCR confidence in [0, 1]',
  })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1)
  ocrConfidence?: number | null;

  @ApiPropertyOptional({
    example: '[OCR_FAILED] Unreadable scan pages',
    maxLength: 2000,
    nullable: true,
    description: "Short, safe failure reason; required when status is 'error'",
  })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  reason?: string | null;
}
