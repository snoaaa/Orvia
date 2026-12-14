import { ApiProperty } from '@nestjs/swagger';

export class RagConsumptionLimitsEntity {
  @ApiProperty({ example: 100, nullable: true, type: Number })
  dailyUserQuestionLimit: number | null;

  @ApiProperty({ example: 2000, nullable: true, type: Number })
  dailySchoolQuestionLimit: number | null;

  @ApiProperty({ example: 10, nullable: true, type: Number })
  dailyBudgetUsd: number | null;

  @ApiProperty({ example: 0.7 })
  dailyBudgetWarnRatio: number;

  @ApiProperty({ example: false })
  fallbackEnabled: boolean;

  constructor(partial: RagConsumptionLimitsEntity) {
    Object.assign(this, partial);
  }
}

export class RagGlobalConsumptionEntity {
  @ApiProperty({ example: 2.3456 })
  spendUsd: number;

  @ApiProperty({ example: 10, nullable: true, type: Number })
  budgetUsd: number | null;

  @ApiProperty({ example: 7.6544, nullable: true, type: Number })
  remainingUsd: number | null;

  @ApiProperty({ example: 0.2346, nullable: true, type: Number, description: 'spendUsd / budgetUsd ratio (0..1+)' })
  utilizationRatio: number | null;

  @ApiProperty({ example: 7, nullable: true, type: Number })
  warnThresholdUsd: number | null;

  @ApiProperty({ example: false })
  warningReached: boolean;

  @ApiProperty({ example: false })
  budgetExceeded: boolean;

  @ApiProperty({ example: 145 })
  questionsToday: number;

  @ApiProperty({ example: 142 })
  requestsToday: number;

  constructor(partial: RagGlobalConsumptionEntity) {
    Object.assign(this, partial);
  }
}

export class RagSchoolConsumptionEntity {
  @ApiProperty({ example: 'school-1' })
  schoolId: string;

  @ApiProperty({ example: 'Ecole Centrale' })
  schoolName: string;

  @ApiProperty({ example: 85 })
  questionsToday: number;

  @ApiProperty({ example: 2000, nullable: true, type: Number })
  dailyLimit: number | null;

  @ApiProperty({ example: 0.0425, nullable: true, type: Number })
  utilizationRatio: number | null;

  @ApiProperty({ example: false })
  limitReached: boolean;

  @ApiProperty({ example: 83 })
  requestsToday: number;

  @ApiProperty({ example: 0.412 })
  spendUsd: number;

  constructor(partial: RagSchoolConsumptionEntity) {
    Object.assign(this, partial);
  }
}

export class RagUserConsumptionEntity {
  @ApiProperty({ example: 'user-1' })
  userId: string;

  @ApiProperty({ example: 'alice@school.edu' })
  email: string;

  @ApiProperty({ example: 'Alice Martin' })
  fullName: string;

  @ApiProperty({ example: ['school-1'], type: [String] })
  schoolIds: string[];

  @ApiProperty({ example: 24 })
  questionsToday: number;

  @ApiProperty({ example: 100, nullable: true, type: Number })
  dailyLimit: number | null;

  @ApiProperty({ example: 0.24, nullable: true, type: Number })
  utilizationRatio: number | null;

  @ApiProperty({ example: false })
  limitReached: boolean;

  @ApiProperty({ example: 24 })
  requestsToday: number;

  @ApiProperty({ example: 0.098 })
  spendUsd: number;

  constructor(partial: RagUserConsumptionEntity) {
    Object.assign(this, partial);
  }
}

export class RagConsumptionEntity {
  @ApiProperty({ example: '2026-12-14', description: 'UTC calendar day (YYYY-MM-DD)' })
  date: string;

  @ApiProperty({ example: 'platform', enum: ['platform', 'school'] })
  scope: 'platform' | 'school';

  @ApiProperty({ type: RagConsumptionLimitsEntity })
  limits: RagConsumptionLimitsEntity;

  @ApiProperty({
    type: RagGlobalConsumptionEntity,
    nullable: true,
    description: 'Platform-wide daily spend and budget status (null for school-scoped admins)',
  })
  global: RagGlobalConsumptionEntity | null;

  @ApiProperty({ type: [RagSchoolConsumptionEntity] })
  schools: RagSchoolConsumptionEntity[];

  @ApiProperty({ type: [RagUserConsumptionEntity] })
  topUsers: RagUserConsumptionEntity[];

  constructor(partial: RagConsumptionEntity) {
    Object.assign(this, partial);
  }
}
