import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Max, Min } from 'class-validator';

export class RagConsumptionQueryDto {
  @ApiPropertyOptional({ example: '123e4567-e89b-12d3-a456-426614174001', description: 'Filter school and top-user consumption by school' })
  @IsString()
  @IsOptional()
  schoolId?: string;

  @ApiPropertyOptional({ example: 20, description: 'Maximum top users to return for today (1-100)' })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  @IsOptional()
  topUsersLimit?: number;
}
