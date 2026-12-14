import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { AuthenticatedUser } from '../../auth/types/authenticated-user.js';
import { schoolsWithPermission } from '../../auth/utils/school-scope.util.js';
import { PrismaService } from '../../database/prisma.service.js';
import type { OverviewRange } from '../../overview/dto/overview-query.dto.js';
import type { RagSummaryQueryDto } from '../dto/rag-summary-query.dto.js';
import { RagSummaryEntity, RagSummaryPointEntity, RagSummaryTotalsEntity } from '../entities/rag-summary.entity.js';
import { buildRagBuckets, ragBucketSql, ragBucketStart } from '../utils/time-buckets.util.js';

export const METRICS_PERMISSION = 'metrics:view';

export interface RagSummaryBucketRow {
  bucket: string;
  requests: bigint | number;
  errors: bigint | number | null;
  notEnough: bigint | number | null;
  latencySum: bigint | number | null;
  costSum: number | null;
  tokensInSum: bigint | number | null;
  tokensOutSum: bigint | number | null;
}

/**
 * Aggregated RAG telemetry for the admin dashboard (#130, #264), computed strictly from persisted
 * `rag_request_metrics` and `answer_reports` rows scoped to the caller's schools.
 */
@Injectable()
export class RagSummaryService {
  constructor(private readonly prisma: PrismaService) {}

  async getSummary(actor: AuthenticatedUser, query: RagSummaryQueryDto = {}): Promise<RagSummaryEntity> {
    const range: OverviewRange = query.range ?? '7d';
    const buckets = buildRagBuckets(range);
    const since = ragBucketStart(buckets[0], range);
    const scope = schoolsWithPermission(actor, METRICS_PERMISSION);
    const scopeName = scope === 'all' ? 'platform' : 'school';

    const schoolIds = this.resolveSchoolIds(scope, query.schoolId);
    if (schoolIds !== 'all' && schoolIds.length === 0) {
      return buildRagSummary(range, scopeName, since, buckets, [], [], null);
    }
    const schoolFilter =
      schoolIds === 'all' ? Prisma.empty : Prisma.sql`AND s.school_id IN (${Prisma.join(schoolIds)})`;

    const metricBucket = ragBucketSql(range, 'm.created_at');
    const reportBucket = ragBucketSql(range, 'r.created_at');

    const [metricRows, reportRows] = await Promise.all([
      this.prisma.$queryRaw<RagSummaryBucketRow[]>`
        SELECT ${metricBucket} AS bucket,
               COUNT(*) AS requests,
               SUM(CASE WHEN m.status NOT IN ('success', 'fallback') THEN 1 ELSE 0 END) AS errors,
               SUM(CASE WHEN m.insufficient_evidence THEN 1 ELSE 0 END) AS notEnough,
               SUM(m.latency_total_ms) AS latencySum,
               SUM(m.cost) AS costSum,
               SUM(m.tokens_in) AS tokensInSum,
               SUM(m.tokens_out) AS tokensOutSum
        FROM rag_request_metrics m
        JOIN messages msg ON msg.id = m.message_id
        JOIN conversations c ON c.id = msg.conversation_id
        JOIN spaces s ON s.id = c.space_id
        WHERE m.created_at >= ${since}
          AND msg.deleted_at IS NULL
          AND c.deleted_at IS NULL
          ${schoolFilter}
        GROUP BY bucket`,
      this.prisma.$queryRaw<Array<{ bucket: string; reports: bigint | number }>>`
        SELECT ${reportBucket} AS bucket, COUNT(*) AS reports
        FROM answer_reports r
        JOIN messages msg ON msg.id = r.message_id
        JOIN conversations c ON c.id = msg.conversation_id
        JOIN spaces s ON s.id = c.space_id
        WHERE r.created_at >= ${since}
          AND msg.deleted_at IS NULL
          AND c.deleted_at IS NULL
          ${schoolFilter}
        GROUP BY bucket`,
    ]);

    const requests = metricRows.reduce((sum, row) => sum + Number(row.requests), 0);
    const p95 = requests === 0 ? null : await this.percentile95(since, schoolFilter, requests);
    return buildRagSummary(range, scopeName, since, buckets, metricRows, reportRows, p95);
  }

  private resolveSchoolIds(scope: 'all' | string[], schoolId?: string): 'all' | string[] {
    if (scope === 'all') return schoolId ? [schoolId] : 'all';
    if (schoolId) return scope.includes(schoolId) ? [schoolId] : [];
    return scope;
  }

  private async percentile95(since: Date, schoolFilter: Prisma.Sql, count: number): Promise<number | null> {
    const offset = Math.max(0, Math.ceil(0.95 * count) - 1);
    const rows = await this.prisma.$queryRaw<Array<{ latency: number }>>`
      SELECT m.latency_total_ms AS latency
      FROM rag_request_metrics m
      JOIN messages msg ON msg.id = m.message_id
      JOIN conversations c ON c.id = msg.conversation_id
      JOIN spaces s ON s.id = c.space_id
      WHERE m.created_at >= ${since}
        AND msg.deleted_at IS NULL
        AND c.deleted_at IS NULL
        ${schoolFilter}
      ORDER BY m.latency_total_ms ASC
      LIMIT 1 OFFSET ${offset}`;
    return rows.length > 0 ? Number(rows[0].latency) : null;
  }
}

export function buildRagSummary(
  range: OverviewRange,
  scope: 'platform' | 'school',
  since: Date,
  buckets: string[],
  metricRows: RagSummaryBucketRow[],
  reportRows: Array<{ bucket: string; reports: bigint | number }>,
  p95LatencyMs: number | null,
): RagSummaryEntity {
  const metrics = new Map(metricRows.map((row) => [row.bucket, row]));
  const reports = new Map(reportRows.map((row) => [row.bucket, Number(row.reports)]));

  let requests = 0;
  let errors = 0;
  let notEnough = 0;
  let latencySum = 0;
  let totalCost = 0;
  let totalTokensIn = 0;
  let totalTokensOut = 0;

  const series = buckets.map((bucket) => {
    const row = metrics.get(bucket);
    const pointRequests = Number(row?.requests ?? 0);
    const pointErrors = Number(row?.errors ?? 0);
    const pointLatency = Number(row?.latencySum ?? 0);
    const pointCost = Math.round(Number(row?.costSum ?? 0) * 1e8) / 1e8;

    requests += pointRequests;
    errors += pointErrors;
    notEnough += Number(row?.notEnough ?? 0);
    latencySum += pointLatency;
    totalCost += pointCost;
    totalTokensIn += Number(row?.tokensInSum ?? 0);
    totalTokensOut += Number(row?.tokensOutSum ?? 0);

    return new RagSummaryPointEntity({
      bucket,
      requests: pointRequests,
      errors: pointErrors,
      avgLatencyMs: pointRequests > 0 ? Math.round(pointLatency / pointRequests) : null,
      cost: pointCost,
      reports: reports.get(bucket) ?? 0,
    });
  });

  const rate = (part: number) => (requests > 0 ? Math.round((part / requests) * 10_000) / 10_000 : null);
  const roundedCost = Math.round(totalCost * 1e8) / 1e8;
  return new RagSummaryEntity({
    range,
    scope,
    since,
    totals: new RagSummaryTotalsEntity({
      requests,
      errors,
      errorRate: rate(errors),
      avgLatencyMs: requests > 0 ? Math.round(latencySum / requests) : null,
      p95LatencyMs,
      notEnoughEvidence: notEnough,
      notEnoughEvidenceRate: rate(notEnough),
      totalCost: roundedCost,
      avgCost: requests > 0 ? Math.round((roundedCost / requests) * 1e8) / 1e8 : null,
      totalTokensIn,
      totalTokensOut,
      reports: series.reduce((sum, point) => sum + point.reports, 0),
    }),
    series,
  });
}
