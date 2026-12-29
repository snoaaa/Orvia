import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsUUID } from 'class-validator';

/** Query for GET /documents/offline-estimate (#287). */
export class OfflineEstimateQueryDto {
  @ApiPropertyOptional({
    example: '123e4567-e89b-12d3-a456-426614174011',
    description: 'Also return the documents of this space (what to download), not only the totals',
  })
  @IsUUID()
  @IsOptional()
  spaceId?: string;
}
