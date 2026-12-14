import { Body, Controller, Get, Optional, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { CurrentUser, RequirePermission } from '../../auth/decorators/auth.decorators.js';
import type { AuthenticatedUser } from '../../auth/types/authenticated-user.js';
import { CreateRagMetricDto, QueryRagMetricsDto, RagConsumptionQueryDto, RagSummaryQueryDto } from '../dto/index.js';
import { RagConsumptionEntity, RagRequestMetricEntity, RagSummaryEntity } from '../entities/index.js';
import { RagBudgetGuardService } from '../services/rag-budget-guard.service.js';
import { RagPerformanceService } from '../services/rag-performance.service.js';
import { RagSummaryService } from '../services/rag-summary.service.js';

@ApiTags('RAG Performance')
@ApiBearerAuth('bearer-jwt')
@ApiResponse({ status: 401, description: 'Missing, invalid or expired token' })
@ApiResponse({ status: 403, description: 'Missing permission or suspended account' })
@Controller('rag-performance')
export class RagPerformanceController {
  constructor(
    private readonly ragService: RagPerformanceService,
    @Optional() private readonly summaryService?: RagSummaryService,
    @Optional() private readonly budgetGuardService?: RagBudgetGuardService,
  ) {}

  @Get('metrics')
  @RequirePermission('metrics:view')
  @ApiOperation({ summary: 'List RAG performance and latency telemetry (scoped to school) (§4.5, §4.7, #89, #264)' })
  @ApiResponse({ status: 200, description: 'RAG metrics list', type: [RagRequestMetricEntity] })
  async getMetrics(
    @Query() query: QueryRagMetricsDto,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<RagRequestMetricEntity[]> {
    return this.ragService.findAllMetrics(query, actor);
  }

  @Get('summary')
  @RequirePermission('metrics:view')
  @ApiOperation({ summary: 'Aggregated RAG latency, cost, error rate & insufficient-evidence metrics (#130, #264)' })
  @ApiResponse({ status: 200, description: 'Aggregated RAG metrics summary', type: RagSummaryEntity })
  async getSummary(
    @Query() query: RagSummaryQueryDto,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<RagSummaryEntity> {
    if (!this.summaryService) {
      throw new Error('RagSummaryService is not configured');
    }
    return this.summaryService.getSummary(actor, query);
  }

  @Get('consumption')
  @RequirePermission('metrics:view')
  @ApiOperation({ summary: 'Daily RAG question quotas, global spend guard & top consumers (#265)' })
  @ApiResponse({ status: 200, description: 'Daily RAG quota and credit consumption status', type: RagConsumptionEntity })
  async getConsumption(
    @Query() query: RagConsumptionQueryDto,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<RagConsumptionEntity> {
    if (!this.budgetGuardService) {
      throw new Error('RagBudgetGuardService is not configured');
    }
    return this.budgetGuardService.getConsumption(actor, query);
  }

  @Post('metrics')
  @RequirePermission('metrics:view')
  @ApiOperation({ summary: 'Record telemetry for a RAG execution' })
  @ApiResponse({ status: 201, description: 'Metric recorded', type: RagRequestMetricEntity })
  async createMetric(@Body() dto: CreateRagMetricDto): Promise<RagRequestMetricEntity> {
    return this.ragService.recordMetric(dto);
  }
}
