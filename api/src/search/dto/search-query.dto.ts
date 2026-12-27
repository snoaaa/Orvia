import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsIn, IsInt, IsISO8601, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';
import { DOCUMENT_TYPES, type DocumentType } from '../../documents/utils/document-filters.util.js';

export const SEARCH_LANGUAGES = ['fr', 'en'] as const;
export type SearchLanguage = (typeof SEARCH_LANGUAGES)[number];

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Query of the corpus search (#281, §4.4). Same `page`/`limit` contract as the lists; the filters combine with AND. */
export class SearchQueryDto {
  @ApiProperty({
    example: 'student card renewal',
    description: 'Keywords or a sentence, matched by words and by meaning (2-200 characters)',
  })
  // Control characters become spaces: they never reach the search service.
  @Transform(({ value }) => (typeof value === 'string' ? value.replace(/[\p{Cc}\s]+/gu, ' ').trim() : value))
  @IsString()
  @MinLength(2)
  @MaxLength(200)
  q: string;

  @ApiPropertyOptional({ example: '123e4567-e89b-12d3-a456-426614174011', description: 'Only documents of this space' })
  @IsUUID('all')
  @IsOptional()
  spaceId?: string;

  @ApiPropertyOptional({ enum: DOCUMENT_TYPES, description: 'File type' })
  @IsIn(DOCUMENT_TYPES)
  @IsOptional()
  type?: DocumentType;

  @ApiPropertyOptional({ enum: SEARCH_LANGUAGES, description: 'Language of the passage' })
  @IsIn(SEARCH_LANGUAGES)
  @IsOptional()
  language?: SearchLanguage;

  @ApiPropertyOptional({ example: '2026-09-01', description: 'Only documents added on or after this day (YYYY-MM-DD, UTC)' })
  @Matches(DAY, { message: 'from must be a day (YYYY-MM-DD)' })
  @IsISO8601({ strict: true })
  @IsOptional()
  from?: string;

  @ApiPropertyOptional({ example: '2026-12-31', description: 'Only documents added on or before this day (YYYY-MM-DD, UTC)' })
  @Matches(DAY, { message: 'to must be a day (YYYY-MM-DD)' })
  @IsISO8601({ strict: true })
  @IsOptional()
  to?: string;

  @ApiPropertyOptional({ example: 1, default: 1, description: 'Page number (minimum 1)' })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @IsOptional()
  page?: number;

  @ApiPropertyOptional({ example: 10, default: 10, description: 'Documents per page (1-50)' })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  @IsOptional()
  limit?: number;
}
