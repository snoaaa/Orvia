import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min } from 'class-validator';

export const COLLECTION_REINDEX_BUILD_MODES = ['blue_green', 'in_place'] as const;
export type CollectionReindexBuildMode = (typeof COLLECTION_REINDEX_BUILD_MODES)[number];

/** Optional body for POST /documents/collection/reindex (#238). */
export class TriggerCollectionReindexDto {
  @ApiPropertyOptional({
    description:
      'Restrict reindexing to a specific school UUID. Required for SCHOOL_ADMIN; omit for a platform-wide collection rebuild (PLATFORM_ADMIN only).',
  })
  @IsOptional()
  @IsUUID()
  schoolId?: string;

  @ApiPropertyOptional({
    enum: COLLECTION_REINDEX_BUILD_MODES,
    description:
      'Rebuild strategy: "blue_green" builds a shadow collection before switching; "in_place" reindexes into the active collection.',
  })
  @IsOptional()
  @IsIn(COLLECTION_REINDEX_BUILD_MODES)
  buildMode?: CollectionReindexBuildMode;

  @ApiPropertyOptional({ maxLength: 128 })
  @IsOptional()
  @IsString()
  @MaxLength(128)
  targetCollectionName?: string;

  @ApiPropertyOptional({ maxLength: 64 })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  configVersion?: string;

  @ApiPropertyOptional({ maxLength: 128 })
  @IsOptional()
  @IsString()
  @MaxLength(128)
  embeddingModel?: string;

  @ApiPropertyOptional({ maxLength: 64 })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  embeddingModelVersion?: string;

  @ApiPropertyOptional({ minimum: 1, maximum: 16384 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(16384)
  embeddingDimension?: number;

  @ApiPropertyOptional({ minimum: 32, maximum: 8192 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(32)
  @Max(8192)
  chunkSizeTokens?: number;

  @ApiPropertyOptional({ minimum: 0, maximum: 4096 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(4096)
  chunkOverlapTokens?: number;

  @ApiPropertyOptional({ maxLength: 64 })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  promptVersion?: string;

  @ApiPropertyOptional({ default: true })
  @IsOptional()
  @IsBoolean()
  autoCutover?: boolean;

  @ApiPropertyOptional({ default: true })
  @IsOptional()
  @IsBoolean()
  deleteOldCollection?: boolean;

  @ApiPropertyOptional({ maxLength: 128 })
  @IsOptional()
  @IsString()
  @MaxLength(128)
  idempotencyKey?: string;
}
