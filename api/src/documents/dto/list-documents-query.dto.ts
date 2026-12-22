import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { DOCUMENT_STATUSES, DOCUMENT_TYPES, type DocumentStatus, type DocumentType, parseTags } from '../utils/document-filters.util.js';

const trimmed = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

/**
 * Query for the paginated document list (#111). Same `page`/`limit` contract as
 * `ListUsersQueryDto` / `ListSchoolsQueryDto`; every filter is optional and they combine with AND.
 */
export class ListDocumentsQueryDto {
  @ApiPropertyOptional({ example: 1, default: 1, description: 'Page number (minimum 1)' })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @IsOptional()
  page?: number;

  @ApiPropertyOptional({ example: 10, default: 10, description: 'Items per page (1-100)' })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  @IsOptional()
  limit?: number;

  @ApiPropertyOptional({ example: '123e4567-e89b-12d3-a456-426614174011', description: 'Only documents of this space' })
  @IsUUID('all')
  @IsOptional()
  spaceId?: string;

  @ApiPropertyOptional({ example: 'algebra', description: 'Search in the title (case-insensitive, 1-200 characters)' })
  @Transform(trimmed)
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  @IsOptional()
  q?: string;

  @ApiPropertyOptional({
    type: String,
    example: 'math,physics',
    description: 'Comma-separated tags; a document must carry all of them as whole tags (up to 10)',
  })
  // `?tags=a,b` and repeated `?tags=a,b&tags=c` both give ['a', 'b', 'c'].
  @Transform(({ value }) => {
    if (Array.isArray(value)) return value.flatMap((v) => (typeof v === 'string' ? parseTags(v) : [v]));
    return typeof value === 'string' ? parseTags(value) : value;
  })
  @IsString({ each: true })
  @ArrayMaxSize(10)
  @IsOptional()
  tags?: string[];

  @ApiPropertyOptional({
    type: String,
    example: 'pending,ocr,segmentation,indexing',
    description:
      'Processing status of the current version: one, or several comma-separated (any of them matches), e.g. ' +
      'every status still in processing (#118). Values: ' +
      DOCUMENT_STATUSES.join(', ') +
      '. Readers who do not manage documents only ever see available ones.',
  })
  // `?status=error`, `?status=pending,ocr` and repeated `?status=pending&status=ocr` are all accepted.
  @Transform(({ value }) => {
    if (value === undefined || value === null) return value;
    const split = (v: unknown) => (typeof v === 'string' ? v.split(',').map((s) => s.trim()).filter(Boolean) : [v]);
    return Array.isArray(value) ? value.flatMap(split) : split(value);
  })
  @IsIn(DOCUMENT_STATUSES, { each: true })
  @ArrayUnique()
  @IsOptional()
  status?: DocumentStatus[];

  @ApiPropertyOptional({ enum: DOCUMENT_TYPES, description: 'File type of the current version' })
  @IsIn(DOCUMENT_TYPES)
  @IsOptional()
  type?: DocumentType;
}
