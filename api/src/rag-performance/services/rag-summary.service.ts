import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { AuthenticatedUser } from '../../auth/types/authenticated-user.js';
import { schoolsWithPermission } from '../../auth/utils/school-scope.util.js';
import { PrismaService } from '../../database/prisma.service.js';
import type { OverviewRange } from '../../overview/dto/overview-query.dto.js';
import { bucketSql, bucketStart, buildBuckets } from '../../overview/utils/time-buckets.util.js';
import type { RagSummaryQueryDto } from '../dto/rag-summary-query.dto.js';
import { RagSummaryEntity, RagSummaryPointEntity, RagSummaryTotalsEntity } from '../entities/rag-summary.entity.js';

export const METRICS_PERMISSION = 'metrics:view';
/** `rag_request_metrics.status` of a request that answered. Anything else counts as an error. */
export const SUCCESS_STATUS = 'success';

export interface BucketRow {
  bucket: string;
  requests: bigint;
  errors: bigint | null;
  notEnough: bigint | null;
  latencySum: bigint | number | null;
}

/**
 * Chat assistant (RAG) metrics for the dashboard (#130, spec §4.5, §5.1), computed from `rag_request_metrics`
 * (filled per request by #128) and `answer_reports`. Scoped like the monitoring pages: platform admins see
 * every school, school admins their own school(s); a metric belongs to the school of its conversation's space.
 * Counts and averages are computed by the database; the 95th percentile with one indexed lookup.
 */
@Injectable()
export class RagSummaryService {
  constructor(private readonly prisma: PrismaService) {}

  async getSummary(actor: AuthenticatedUser, query: RagSummaryQueryDto = {}): Promise<RagSummaryEntity> {
    const range: OverviewRange = query.range ?? '7d';
    const buckets = buildBuckets(range);
    const since = bucketStart(buckets[0], range);
    const scope = schoolsWithPermission(actor, METRICS_PERMISSION);
    const scopeName = scope === 'all' ? 'platform' : 'school';

    const schoolIds = this.schoolIds(scope, query.schoolId);
    if (schoolIds !== 'all' && schoolIds.length === 0) {
      return summary(range, scopeName, since, buckets, [], [], null);
    }
    const schoolFilter =
      schoolIds === 'all' ? Prisma.empty : Prisma.sql`AND s.school_id IN (${Prisma.join(schoolIds)})`;

    const metricBucket = bucketSql(range, 'm.created_at');
    const reportBucket = bucketSql(range, 'r.created_at');
    const [metricRows, reportRows] = await Promise.all([
      this.prisma.$queryRaw<BucketRow[]>`
        SELECT ${metricBucket} AS bucket,
               COUNT(*) AS requests,
               SUM(CASE WHEN m.status <> ${SUCCESS_STATUS} THEN 1 ELSE 0 END) AS errors,
               SUM(CASE WHEN m.insufficient_evidence THEN 1 ELSE 0 END) AS notEnough,
               SUM(m.latency_total_ms) AS latencySum
        FROM rag_request_metrics m
        JOIN messages msg ON msg.id = m.message_id
        JOIN conversations c ON c.id = msg.conversation_id
        JOIN spaces s ON s.id = c.space_id
        WHERE m.created_at >= ${since} ${schoolFilter}
        GROUP BY bucket`,
      this.prisma.$queryRaw<Array<{ bucket: string; reports: bigint }>>`
        SELECT ${reportBucket} AS bucket, COUNT(*) AS reports
        FROM answer_reports r
        JOIN messages msg ON msg.id = r.message_id
        JOIN conversations c ON c.id = msg.conversation_id
        JOIN spaces s ON s.id = c.space_id
        WHERE r.created_at >= ${since} ${schoolFilter}
        GROUP BY bucket`,
    ]);

    const requests = metricRows.reduce((sum, row) => sum + Number(row.requests), 0);
    const p95 = requests === 0 ? null : await this.percentile95(since, schoolFilter, requests);
    return summary(range, scopeName, since, buckets, metricRows, reportRows, p95);
  }

  /**
   * The school ids to keep, or 'all': platform admins see everything (or the school asked for); others their
   * schools, narrowed to `schoolId`, and nothing for a school outside them.
   */
  private schoolIds(scope: 'all' | string[], schoolId?: string): 'all' | string[] {
    if (scope === 'all') return schoolId ? [schoolId] : 'all';
    if (schoolId) return scope.includes(schoolId) ? [schoolId] : [];
    return scope;
  }

  /** Nearest-rank 95th percentile of the latency: the value at rank ceil(0.95 n), read with one ordered lookup. */
  private async percentile95(since: Date, schoolFilter: Prisma.Sql, count: number): Promise<number | null> {
    const offset = Math.max(0, Math.ceil(0.95 * count) - 1);
    const rows = await this.prisma.$queryRaw<Array<{ latency: number }>>`
      SELECT m.latency_total_ms AS latency
      FROM rag_request_metrics m
      JOIN messages msg ON msg.id = m.message_id
      JOIN conversations c ON c.id = msg.conversation_id
      JOIN spaces s ON s.id = c.space_id
      WHERE m.created_at >= ${since} ${schoolFilter}
      ORDER BY m.latency_total_ms ASC
      LIMIT 1 OFFSET ${offset}`;
    return rows.length > 0 ? Number(rows[0].latency) : null;
  }
}

/** Builds the answer: one point per bucket (gaps as 0) and the totals over the period. */
export function summary(
  range: OverviewRange,
  scope: 'platform' | 'school',
  since: Date,
  buckets: string[],
  metricRows: BucketRow[],
  reportRows: Array<{ bucket: string; reports: bigint }>,
  p95LatencyMs: number | null,
): RagSummaryEntity {
  const metrics = new Map(metricRows.map((row) => [row.bucket, row]));
  const reports = new Map(reportRows.map((row) => [row.bucket, Number(row.reports)]));

  let requests = 0;
  let errors = 0;
  let notEnough = 0;
  let latencySum = 0;
  const series = buckets.map((bucket) => {
    const row = metrics.get(bucket);
    const pointRequests = Number(row?.requests ?? 0);
    const pointErrors = Number(row?.errors ?? 0);
    const pointLatency = Number(row?.latencySum ?? 0);
    requests += pointRequests;
    errors += pointErrors;
    notEnough += Number(row?.notEnough ?? 0);
    latencySum += pointLatency;
    return new RagSummaryPointEntity({
      bucket,
      requests: pointRequests,
      errors: pointErrors,
      avgLatencyMs: pointRequests > 0 ? Math.round(pointLatency / pointRequests) : null,
      reports: reports.get(bucket) ?? 0,
    });
  });

  const rate = (part: number) => (requests > 0 ? Math.round((part / requests) * 10_000) / 10_000 : null);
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
      reports: series.reduce((sum, point) => sum + point.reports, 0),
    }),
    series,
  });
}
