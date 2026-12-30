import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsISO8601,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import {
  AR_FICHE_STATUSES,
  AR_INTERVENTION_STATUSES,
  AR_STEPS_MAX,
  type ArFicheStatus,
  type ArInterventionStatus,
} from '../constants/ar.constants.js';

const cleanString = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.replace(/[\p{Cc}]+/gu, ' ').trim() : value;

/** One step of an AR fiche (create/update payload). */
export class ArStepDto {
  @ApiProperty({ example: 'Switch off the power', description: 'Short step title (1-200 characters)' })
  @Transform(cleanString)
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  title: string;

  @ApiPropertyOptional({ example: 'Press the red button and wait for the light to go off.', description: 'Short instruction' })
  @Transform(cleanString)
  @IsString()
  @MaxLength(2000)
  @IsOptional()
  instruction?: string;

  @ApiPropertyOptional({ example: 'Wear gloves. High voltage.', description: 'Safety warning shown with the step' })
  @Transform(cleanString)
  @IsString()
  @MaxLength(500)
  @IsOptional()
  warning?: string;

  @ApiPropertyOptional({
    example: { x: 0.5, y: 0.35, z: 0.2, label: 'Power switch' },
    description: 'Overlay marker: finite x/y(/z/rotation/scale) coordinates and an optional short label',
  })
  @IsObject()
  @IsOptional()
  marker?: Record<string, unknown>;

  @ApiPropertyOptional({ example: 'power switch steps', description: 'Query for the RAG evidence search ("Voir la preuve")' })
  @Transform(cleanString)
  @IsString()
  @MinLength(2)
  @MaxLength(200)
  @IsOptional()
  evidenceQuery?: string;

  @ApiPropertyOptional({ example: '123e4567-e89b-12d3-a456-426614174010', description: 'Preferred evidence document (in the fiche space)' })
  @IsUUID('all')
  @IsOptional()
  evidenceDocumentId?: string;

  @ApiPropertyOptional({ example: '123e4567-e89b-12d3-a456-426614174012', description: 'Preferred evidence version' })
  @IsUUID('all')
  @IsOptional()
  evidenceVersionId?: string;

  @ApiPropertyOptional({ example: 'page-4', description: 'Preferred page or image identifier' })
  @Transform(cleanString)
  @IsString()
  @MaxLength(191)
  @IsOptional()
  evidencePageOrImageId?: string;
}

export class CreateArFicheDto {
  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174011', description: 'Document space the fiche belongs to' })
  @IsUUID('all')
  spaceId: string;

  @ApiProperty({ example: 'Lab pump P-12', description: 'Equipment or zone name (1-200 characters)' })
  @Transform(cleanString)
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  title: string;

  @ApiPropertyOptional({ example: 'Centrifugal pump of the water loop.', description: 'Description shown when selecting a fiche' })
  @Transform(cleanString)
  @IsString()
  @MaxLength(4000)
  @IsOptional()
  description?: string;

  @ApiPropertyOptional({ enum: AR_FICHE_STATUSES, default: 'draft', description: 'Only published fiches are offered on mobile' })
  @IsIn(AR_FICHE_STATUSES)
  @IsOptional()
  status?: ArFicheStatus;

  @ApiPropertyOptional({ type: [ArStepDto], description: 'Ordered steps (max 50)' })
  @IsArray()
  @ArrayMaxSize(AR_STEPS_MAX)
  @ValidateNested({ each: true })
  @Type(() => ArStepDto)
  @IsOptional()
  steps?: ArStepDto[];
}

export class UpdateArFicheDto {
  @ApiPropertyOptional({ example: 'Lab pump P-12' })
  @Transform(cleanString)
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  @IsOptional()
  title?: string;

  @ApiPropertyOptional({ example: 'Centrifugal pump of the water loop.' })
  @Transform(cleanString)
  @IsString()
  @MaxLength(4000)
  @IsOptional()
  description?: string;

  @ApiPropertyOptional({ enum: AR_FICHE_STATUSES })
  @IsIn(AR_FICHE_STATUSES)
  @IsOptional()
  status?: ArFicheStatus;

  @ApiPropertyOptional({ example: '123e4567-e89b-12d3-a456-426614174011', description: 'Move the fiche to another space' })
  @IsUUID('all')
  @IsOptional()
  spaceId?: string;

  @ApiPropertyOptional({ type: [ArStepDto], description: 'Replaces all steps when present (max 50)' })
  @IsArray()
  @ArrayMaxSize(AR_STEPS_MAX)
  @ValidateNested({ each: true })
  @Type(() => ArStepDto)
  @IsOptional()
  steps?: ArStepDto[];
}

export class ListArFichesQueryDto {
  @ApiPropertyOptional({ example: '123e4567-e89b-12d3-a456-426614174011', description: 'Only fiches of this space' })
  @IsUUID('all')
  @IsOptional()
  spaceId?: string;

  @ApiPropertyOptional({ example: '123e4567-e89b-12d3-a456-426614174001', description: 'Only fiches of this school' })
  @IsUUID('all')
  @IsOptional()
  schoolId?: string;

  @ApiPropertyOptional({ enum: AR_FICHE_STATUSES, description: 'Filter by status' })
  @IsIn(AR_FICHE_STATUSES)
  @IsOptional()
  status?: ArFicheStatus;

  @ApiPropertyOptional({ example: 'pump', description: 'Title or description contains (max 100 characters)' })
  @Transform(cleanString)
  @IsString()
  @MaxLength(100)
  @IsOptional()
  q?: string;

  @ApiPropertyOptional({ example: 1, default: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @IsOptional()
  page?: number;

  @ApiPropertyOptional({ example: 20, default: 20, description: 'Items per page (1-100)' })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  @IsOptional()
  limit?: number;
}

export class ArSearchDto {
  @ApiProperty({ example: 'power switch steps', description: 'Question or passage to find in the fiche space (2-200 characters)' })
  @Transform(({ value }) => (typeof value === 'string' ? value.replace(/[\p{Cc}\s]+/gu, ' ').trim() : value))
  @IsString()
  @MinLength(2)
  @MaxLength(200)
  q: string;
}

export class RecognizeArQueryDto {
  @ApiPropertyOptional({ example: '123e4567-e89b-12d3-a456-426614174011', description: 'Restrict recognition to a space' })
  @IsUUID('all')
  @IsOptional()
  spaceId?: string;
}

export class ListAssistFichesQueryDto {
  @ApiPropertyOptional({ example: '123e4567-e89b-12d3-a456-426614174011', description: 'Only published fiches of this space' })
  @IsUUID('all')
  @IsOptional()
  spaceId?: string;
}

export class CreateArInterventionDto {
  @ApiProperty({ example: '123e4567-e89b-12d3-a456-426614174020', description: 'Fiche being worked on' })
  @IsUUID('all')
  ficheId: string;

  @ApiPropertyOptional({ example: 'device-uuid', description: 'Registered device identifier' })
  @Transform(cleanString)
  @IsString()
  @MaxLength(191)
  @IsOptional()
  deviceId?: string;
}

export class UpdateArInterventionDto {
  @ApiPropertyOptional({
    example: ['123e4567-e89b-12d3-a456-426614174030'],
    description: 'Steps confirmed so far (step ids of the fiche, max 50); the server snapshots their title/position',
  })
  @IsArray()
  @ArrayMaxSize(AR_STEPS_MAX)
  @IsString({ each: true })
  @MaxLength(64, { each: true })
  @IsOptional()
  confirmedStepIds?: string[];

  @ApiPropertyOptional({ example: 'Replaced the seal, no leak.', description: 'Field note (max 2000 characters)' })
  @Transform(cleanString)
  @IsString()
  @MaxLength(2000)
  @IsOptional()
  note?: string;

  @ApiPropertyOptional({ enum: AR_INTERVENTION_STATUSES })
  @IsIn(AR_INTERVENTION_STATUSES)
  @IsOptional()
  status?: ArInterventionStatus;
}

export class ListAdminInterventionsQueryDto {
  @ApiPropertyOptional({ example: '123e4567-e89b-12d3-a456-426614174020' })
  @IsUUID('all')
  @IsOptional()
  ficheId?: string;

  @ApiPropertyOptional({ example: '123e4567-e89b-12d3-a456-426614174000' })
  @IsUUID('all')
  @IsOptional()
  userId?: string;

  @ApiPropertyOptional({ example: '123e4567-e89b-12d3-a456-426614174001' })
  @IsUUID('all')
  @IsOptional()
  schoolId?: string;

  @ApiPropertyOptional({ enum: AR_INTERVENTION_STATUSES })
  @IsIn(AR_INTERVENTION_STATUSES)
  @IsOptional()
  status?: ArInterventionStatus;

  @ApiPropertyOptional({ example: '2026-12-01T00:00:00.000Z', description: 'Started at or after (ISO 8601)' })
  @IsISO8601()
  @IsOptional()
  from?: string;

  @ApiPropertyOptional({ example: '2026-12-31T23:59:59.999Z', description: 'Started at or before (ISO 8601)' })
  @IsISO8601()
  @IsOptional()
  to?: string;

  @ApiPropertyOptional({ example: 1, default: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @IsOptional()
  page?: number;

  @ApiPropertyOptional({ example: 20, default: 20, description: 'Items per page (1-100)' })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  @IsOptional()
  limit?: number;
}

export class ListAssistInterventionsQueryDto {
  @ApiPropertyOptional({ example: 1, default: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @IsOptional()
  page?: number;

  @ApiPropertyOptional({ example: 20, default: 20, description: 'Items per page (1-100)' })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  @IsOptional()
  limit?: number;
}
