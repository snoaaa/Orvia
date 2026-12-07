import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import type { SpaceIndexingScope } from '../dto/trigger-space-indexing.dto.js';

export class SpaceIndexingTriggerResultEntity {
  @ApiProperty({ example: '7c9e6679-7425-40de-944b-e07fc1f90ae7' })
  triggerId: string;

  @ApiProperty({ example: '550e8400-e29b-41d4-a716-446655440001' })
  spaceId: string;

  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174001' })
  schoolId: string;

  @ApiPropertyOptional({ example: 'fr', enum: ['en', 'fr'], nullable: true })
  languageHint: string | null;

  @ApiProperty({ enum: ['all', 'pending_or_error'], example: 'all' })
  scope: SpaceIndexingScope;

  @ApiProperty({ example: 4 })
  totalActiveDocuments: number;

  @ApiProperty({ example: 3 })
  triggeredCount: number;

  @ApiProperty({ example: 1 })
  skippedActiveOutboxCount: number;

  @ApiProperty({ example: 0 })
  skippedNoVersionCount: number;

  @ApiProperty({ type: [String] })
  triggeredDocumentIds: string[];

  @ApiProperty({ type: [String] })
  triggeredVersionIds: string[];

  constructor(partial: Partial<SpaceIndexingTriggerResultEntity>) {
    Object.assign(this, partial);
  }
}
