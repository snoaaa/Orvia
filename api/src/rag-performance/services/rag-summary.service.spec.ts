import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthenticatedUser } from '../../auth/types/authenticated-user.js';
import type { PrismaService } from '../../database/prisma.service.js';
import { buildRagBuckets } from '../utils/time-buckets.util.js';
import { buildRagSummary, RagSummaryService } from './rag-summary.service.js';

const admin = (scope: 'platform' | 'school', schoolIds: string[] = ['school-a']) =>
  ({
    id: 'admin-1',
    isPlatformAdmin: scope === 'platform',
    permissions: ['metrics:view'],
    schoolIds,
    assignments:
      scope === 'platform'
        ? [{ role: 'PLATFORM_ADMIN', scope: 'platform', schoolId: '', groupId: null, permissions: ['*'] }]
        : schoolIds.map((schoolId) => ({
            role: 'SCHOOL_ADMIN',
            scope: 'school',
            schoolId,
            groupId: null,
            permissions: ['metrics:view'],
          })),
  }) as unknown as AuthenticatedUser;

describe('RagSummaryService (#130, #264)', () => {
  let prisma: { $queryRaw: ReturnType<typeof vi.fn> };
  let service: RagSummaryService;

  beforeEach(() => {
    prisma = { $queryRaw: vi.fn() };
    service = new RagSummaryService(prisma as unknown as PrismaService);
  });

  it('computes totals, latency, cost, tokens, rates, and zero-filled series from real DB rows', () => {
    const buckets = buildRagBuckets('7d', new Date('2026-12-14T12:00:00Z'));
    const out = buildRagSummary(
      '7d',
      'platform',
      new Date('2026-12-08T00:00:00Z'),
      buckets,
      [
        {
          bucket: buckets[0],
          requests: 10n,
          errors: 1n,
          notEnough: 2n,
          latencySum: 5000n,
          costSum: 0.0042,
          tokensInSum: 12000n,
          tokensOutSum: 3000n,
        },
        {
          bucket: buckets[6],
          requests: 10n,
          errors: 1n,
          notEnough: 3n,
          latencySum: 3000n,
          costSum: 0.0028,
          tokensInSum: 8000n,
          tokensOutSum: 2000n,
        },
      ],
      [{ bucket: buckets[6], reports: 2n }],
      1250,
    );

    expect(out.totals).toMatchObject({
      requests: 20,
      errors: 2,
      errorRate: 0.1,
      avgLatencyMs: 400,
      p95LatencyMs: 1250,
      notEnoughEvidence: 5,
      notEnoughEvidenceRate: 0.25,
      totalCost: 0.007,
      avgCost: 0.00035,
      totalTokensIn: 20000,
      totalTokensOut: 5000,
      reports: 2,
    });
    expect(out.series).toHaveLength(7);
    expect(out.series[1]).toMatchObject({ requests: 0, errors: 0, avgLatencyMs: null, cost: 0, reports: 0 });
    expect(out.series[6]).toMatchObject({ requests: 10, errors: 1, avgLatencyMs: 300, cost: 0.0028, reports: 2 });
  });

  it('scopes queries to school admin schools and short-circuits when querying another school', async () => {
    const empty = await service.getSummary(admin('school', ['school-a']), { schoolId: 'school-other' });
    expect(empty.totals.requests).toBe(0);
    expect(empty.totals.totalCost).toBe(0);
    expect(prisma.$queryRaw).not.toHaveBeenCalled();

    prisma.$queryRaw
      .mockResolvedValueOnce([
        {
          bucket: buildRagBuckets('7d')[6],
          requests: 4n,
          errors: 0n,
          notEnough: 1n,
          latencySum: 1600n,
          costSum: 0.0012,
          tokensInSum: 4000n,
          tokensOutSum: 1000n,
        },
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ latency: 520 }]);

    const res = await service.getSummary(admin('school', ['school-a']), { range: '7d' });
    expect(res.scope).toBe('school');
    expect(res.totals.requests).toBe(4);
    expect(res.totals.avgLatencyMs).toBe(400);
    expect(res.totals.p95LatencyMs).toBe(520);
    expect(res.totals.notEnoughEvidenceRate).toBe(0.25);
    expect(res.totals.totalCost).toBe(0.0012);
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(3);
  });
});
