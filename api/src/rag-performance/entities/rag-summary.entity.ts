import { ApiProperty } from '@nestjs/swagger';

/** Totals of the chat assistant (RAG) over the period (#130, #264). Latencies and rates are null without requests. */
export class RagSummaryTotalsEntity {
  @ApiProperty({ example: 120, description: 'Questions answered or attempted by the assistant (RAG requests)' })
  requests: number;

  @ApiProperty({ example: 3, description: 'Requests that did not succeed (status error or timeout)' })
  errors: number;

  @ApiProperty({ example: 0.025, nullable: true, type: Number, description: 'errors / requests, from 0 to 1' })
  errorRate: number | null;

  @ApiProperty({ example: 1150, nullable: true, type: Number, description: 'Average total latency, in ms' })
  avgLatencyMs: number | null;

  @ApiProperty({ example: 2400, nullable: true, type: Number, description: '95th percentile of the total latency, in ms' })
  p95LatencyMs: number | null;

  @ApiProperty({ example: 8, description: 'Answers that said the documents did not contain enough evidence' })
  notEnoughEvidence: number;

  @ApiProperty({ example: 0.067, nullable: true, type: Number, description: 'notEnoughEvidence / requests, from 0 to 1' })
  notEnoughEvidenceRate: number | null;

  @ApiProperty({ example: 0.0412, description: 'Total LLM spend in USD across the period' })
  totalCost: number;

  @ApiProperty({ example: 0.000343, nullable: true, type: Number, description: 'Average USD cost per request' })
  avgCost: number | null;

  @ApiProperty({ example: 86400, description: 'Total input tokens consumed across the period' })
  totalTokensIn: number;

  @ApiProperty({ example: 19200, description: 'Total output tokens generated across the period' })
  totalTokensOut: number;

  @ApiProperty({ example: 2, description: 'Answers reported by users in the period' })
  reports: number;

  constructor(partial: RagSummaryTotalsEntity) {
    Object.assign(this, partial);
  }
}

/** One point of the series: a day (`YYYY-MM-DD`) or a month (`YYYY-MM`), UTC. */
export class RagSummaryPointEntity {
  @ApiProperty({ example: '2026-12-08' })
  bucket: string;

  @ApiProperty({ example: 18 })
  requests: number;

  @ApiProperty({ example: 1 })
  errors: number;

  @ApiProperty({ example: 1020, nullable: true, type: Number, description: 'Average latency of the point, in ms' })
  avgLatencyMs: number | null;

  @ApiProperty({ example: 0.0061, description: 'Total USD cost in this bucket' })
  cost: number;

  @ApiProperty({ example: 0 })
  reports: number;

  constructor(partial: RagSummaryPointEntity) {
    Object.assign(this, partial);
  }
}

/** `GET /rag-performance/summary`: the dashboard's chat assistant metrics (#130, #264). */
export class RagSummaryEntity {
  @ApiProperty({ example: '7d', enum: ['7d', '30d', '12m'] })
  range: string;

  @ApiProperty({ example: 'school', enum: ['platform', 'school'], description: "Every school, or the admin's school(s)" })
  scope: 'platform' | 'school';

  @ApiProperty({ example: '2026-12-02T00:00:00.000Z', description: 'Start of the period (UTC)' })
  since: Date;

  @ApiProperty({ type: RagSummaryTotalsEntity })
  totals: RagSummaryTotalsEntity;

  @ApiProperty({ type: [RagSummaryPointEntity], description: 'Oldest to newest, one point per day or month, gaps as 0' })
  series: RagSummaryPointEntity[];

  constructor(partial: RagSummaryEntity) {
    Object.assign(this, partial);
  }
}
