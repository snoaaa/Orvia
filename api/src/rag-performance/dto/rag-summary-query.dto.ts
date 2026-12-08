import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsUUID } from 'class-validator';
import { OVERVIEW_RANGES, type OverviewRange } from '../../overview/dto/overview-query.dto.js';

/** Query of `GET /rag-performance/summary` (#130). Same periods as the dashboard overview. */
export class RagSummaryQueryDto {
  @ApiPropertyOptional({
    enum: OVERVIEW_RANGES,
    default: '7d',
    description: 'Period: the last 7 or 30 days (one point per day) or the last 12 months (one point per month)',
  })
  @IsIn(OVERVIEW_RANGES)
  @IsOptional()
  range?: OverviewRange;

  @ApiPropertyOptional({
    example: '123e4567-e89b-12d3-a456-426614174001',
    description: 'Only this school (platform admins; for a school admin it can only narrow their own schools)',
  })
  // 'loose': the platform's own school has the fixed id 00000000-0000-0000-0000-000000000001.
  @IsUUID('loose')
  @IsOptional()
  schoolId?: string;
}
