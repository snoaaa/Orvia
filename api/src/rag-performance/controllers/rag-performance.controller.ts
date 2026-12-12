import { Body, Controller, Get, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { CurrentUser, RequirePermission } from '../../auth/decorators/auth.decorators.js';
import type { AuthenticatedUser } from '../../auth/types/authenticated-user.js';
import { CreateRagMetricDto, QueryRagMetricsDto, RagSummaryQueryDto } from '../dto/index.js';
import { RagRequestMetricEntity, RagSummaryEntity } from '../entities/index.js';
import { RagPerformanceService } from '../services/rag-performance.service.js';
import { METRICS_PERMISSION, RagSummaryService } from '../services/rag-summary.service.js';

@ApiTags('RAG Performance')
@ApiBearerAuth('bearer-jwt')
@ApiResponse({ status: 401, description: 'Missing, invalid or expired token' })
@ApiResponse({ status: 403, description: 'Missing permission or suspended account' })
@Controller('rag-performance')
export class RagPerformanceController {
  constructor(
    private readonly ragService: RagPerformanceService,
    private readonly summaryService: RagSummaryService,
  ) {}

  @Get('summary')
  @RequirePermission(METRICS_PERMISSION)
  @ApiOperation({
    summary: 'Chat assistant metrics for the dashboard (#130)',
    description:
      'Totals over the period (requests, errors and error rate, average and 95th percentile latency, "not enough ' +
      'evidence" answers, reported answers) and one point per day (7d, 30d) or month (12m). Platform admins see ' +
      'every school or one (schoolId); school admins only their own school(s). Computed from the metrics recorded ' +
      'for each request (#128): all zeros until requests are recorded.',
  })
  @ApiResponse({ status: 200, description: 'Chat assistant metrics', type: RagSummaryEntity })
  @ApiResponse({ status: 400, description: 'Invalid range or school id' })
  async getSummary(
    @Query() query: RagSummaryQueryDto,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<RagSummaryEntity> {
    return this.summaryService.getSummary(actor, query);
  }

  @Get('metrics')
  @RequirePermission('metrics:view')
  @ApiOperation({ summary: 'List RAG performance and latency telemetry (scoped to school) (§4.5, §4.7, #89)' })
  @ApiResponse({ status: 200, description: 'RAG metrics list', type: [RagRequestMetricEntity] })
  async getMetrics(
    @Query() query: QueryRagMetricsDto,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<RagRequestMetricEntity[]> {
    return this.ragService.findAllMetrics(query, actor);
  }

  @Post('metrics')
  @RequirePermission('metrics:view')
  @ApiOperation({ summary: 'Record telemetry for a RAG execution' })
  @ApiResponse({ status: 201, description: 'Metric recorded', type: RagRequestMetricEntity })
  async createMetric(@Body() dto: CreateRagMetricDto): Promise<RagRequestMetricEntity> {
    return this.ragService.recordMetric(dto);
  }
}
