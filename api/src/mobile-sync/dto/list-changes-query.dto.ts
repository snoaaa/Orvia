import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsNotEmpty, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

export const DEFAULT_SYNC_PAGE_SIZE = 100;
export const MAX_SYNC_PAGE_SIZE = 200;

export class ListChangesQueryDto {
  @ApiPropertyOptional({
    description:
      'The `nextCursor` of the last page the app has saved. Leave it out for a first sync, or to download everything again',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(1000)
  @IsOptional()
  cursor?: string;

  @ApiPropertyOptional({
    default: DEFAULT_SYNC_PAGE_SIZE,
    minimum: 1,
    maximum: MAX_SYNC_PAGE_SIZE,
    description: 'Changes per page',
  })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_SYNC_PAGE_SIZE)
  @IsOptional()
  limit?: number;
}
