import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsDateString, IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min, MinLength } from 'class-validator';

const trimmed = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

/** `true`/`false` in a query string (anything else is left for the validator to refuse). */
const booleanQuery = ({ value }: { value: unknown }) => (value === 'true' ? true : value === 'false' ? false : value);

/**
 * Query of `GET /conversations/monitoring` (#129): conversations of the admin's scope, newest activity first.
 * Every filter is optional and they combine with AND.
 */
export class ListMonitoredConversationsQueryDto {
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

  @ApiPropertyOptional({
    example: '123e4567-e89b-12d3-a456-426614174001',
    description: 'Only this school (platform admins; for a school admin it can only narrow their own schools)',
  })
  @IsUUID('loose')
  @IsOptional()
  schoolId?: string;

  @ApiPropertyOptional({ example: 'dupont', description: "User's name or email contains this text (1-100 characters)" })
  @Transform(trimmed)
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  @IsOptional()
  user?: string;

  @ApiPropertyOptional({ example: '2026-11-01', description: 'Conversations with activity on or after this date (ISO 8601)' })
  @IsDateString()
  @IsOptional()
  from?: string;

  @ApiPropertyOptional({ example: '2026-11-30', description: 'Conversations with activity on or before this date (ISO 8601; a date alone includes the whole day)' })
  @IsDateString()
  @IsOptional()
  to?: string;

  @ApiPropertyOptional({ example: true, description: 'true: only conversations with at least one reported answer' })
  @Transform(booleanQuery)
  @IsBoolean()
  @IsOptional()
  reported?: boolean;
}
