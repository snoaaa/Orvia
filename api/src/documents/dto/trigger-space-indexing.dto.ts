import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsOptional } from 'class-validator';

export const SPACE_INDEXING_SCOPES = ['all', 'pending_or_error'] as const;
export type SpaceIndexingScope = (typeof SPACE_INDEXING_SCOPES)[number];

/** Optional body for POST /documents/spaces/:id/reindex (#224). */
export class TriggerSpaceIndexingDto {
  @ApiPropertyOptional({
    enum: SPACE_INDEXING_SCOPES,
    default: 'all',
    description:
      'Versions in the space to trigger: "all" queues every active document with a version; "pending_or_error" queues only pending or failed versions.',
  })
  @IsOptional()
  @IsIn(SPACE_INDEXING_SCOPES)
  scope?: SpaceIndexingScope;

  @ApiPropertyOptional({
    default: false,
    description:
      'Force re-queueing even when a pending or processing outbox event already exists for a version.',
  })
  @IsOptional()
  @IsBoolean()
  force?: boolean;
}
