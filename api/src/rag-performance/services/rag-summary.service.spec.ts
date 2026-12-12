import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthenticatedUser } from '../../auth/types/authenticated-user.js';
import type { PrismaService } from '../../database/prisma.service.js';
import { buildBuckets } from '../../overview/utils/time-buckets.util.js';
import { RagSummaryService, summary } from './rag-summary.service.js';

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

/** The SQL text and values of a `$queryRaw` tagged call. */
const sqlOf = (call: unknown[]) => {
  const [strings, ...values] = call as [TemplateStringsArray, ...unknown[]];
  const flat = (v: unknown): string =>
    v && typeof v === 'object' && 'strings' in v ? (v as { strings: string[] }).strings.join('?') : '?';
  return { text: strings.reduce((acc, s, i) => acc + (i > 0 ? flat(values[i - 1]) : '') + s, ''), values };
};

describe('RAG summary (#130)', () => {
  describe('summary()', () => {
    const buckets = ['2026-12-06', '2026-12-07', '2026-12-08'];
    const since = new Date('2026-12-06T00:00:00Z');

    it('fills every bucket and computes the totals and rates', () => {
      const res = summary(
        '7d',
        'school',
        since,
        buckets,
        [
          { bucket: '2026-12-06', requests: 3n, errors: 1n, notEnough: 1n, latencySum: 3000 },
          { bucket: '2026-12-08', requests: 1n, errors: 0n, notEnough: 0n, latencySum: 1001 },
        ],
        [{ bucket: '2026-12-07', reports: 2n }],
        2400,
      );
      expect(res.series).toEqual([
        { bucket: '2026-12-06', requests: 3, errors: 1, avgLatencyMs: 1000, reports: 0 },
        { bucket: '2026-12-07', requests: 0, errors: 0, avgLatencyMs: null, reports: 2 },
        { bucket: '2026-12-08', requests: 1, errors: 0, avgLatencyMs: 1001, reports: 0 },
      ]);
      expect(res.totals).toEqual({
        requests: 4,
        errors: 1,
        errorRate: 0.25,
        avgLatencyMs: 1000,
        p95LatencyMs: 2400,
        notEnoughEvidence: 1,
        notEnoughEvidenceRate: 0.25,
        reports: 2,
      });
      expect(res).toMatchObject({ range: '7d', scope: 'school', since });
    });

    it('gives null rates and latencies when there is no request', () => {
      const res = summary('7d', 'platform', since, buckets, [], [], null);
      expect(res.totals).toEqual({
        requests: 0,
        errors: 0,
        errorRate: null,
        avgLatencyMs: null,
        p95LatencyMs: null,
        notEnoughEvidence: 0,
        notEnoughEvidenceRate: null,
        reports: 0,
      });
      expect(res.series.every((p) => p.requests === 0 && p.avgLatencyMs === null)).toBe(true);
    });
  });

  describe('buckets', () => {
    it('has one point per day for 7d and 30d, and per month for 12m', () => {
      const now = new Date('2026-12-08T15:00:00Z');
      expect(buildBuckets('7d', now)).toEqual([
        '2026-12-02',
        '2026-12-03',
        '2026-12-04',
        '2026-12-05',
        '2026-12-06',
        '2026-12-07',
        '2026-12-08',
      ]);
      expect(buildBuckets('30d', now)).toHaveLength(30);
      const months = buildBuckets('12m', now);
      expect(months[0]).toBe('2026-01');
      expect(months.at(-1)).toBe('2026-12');
    });
  });

  describe('RagSummaryService', () => {
    const prisma = { $queryRaw: vi.fn() };
    const service = new RagSummaryService(prisma as unknown as PrismaService);

    beforeEach(() => {
      vi.resetAllMocks();
      prisma.$queryRaw
        .mockResolvedValueOnce([{ bucket: buildBuckets('7d').at(-1), requests: 20n, errors: 1n, notEnough: 2n, latencySum: 20000 }])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ latency: 2400 }]);
    });

    it("limits a school admin to their schools, inside the queries", async () => {
      const res = await service.getSummary(admin('school', ['school-a', 'school-b']));
      expect(res.scope).toBe('school');
      const metrics = sqlOf(prisma.$queryRaw.mock.calls[0]);
      expect(metrics.text).toContain('s.school_id IN');
      expect(JSON.stringify(metrics.values)).toContain('school-a');
      expect(JSON.stringify(metrics.values)).toContain('school-b');
      expect(sqlOf(prisma.$queryRaw.mock.calls[1]).text).toContain('s.school_id IN');
    });

    it('gives a school admin nothing for another school, without querying', async () => {
      prisma.$queryRaw.mockReset();
      const res = await service.getSummary(admin('school'), { schoolId: 'school-z' });
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
      expect(res.totals.requests).toBe(0);
      expect(res.series).toHaveLength(7);
    });

    it('lets a platform admin see every school, or one', async () => {
      const all = await service.getSummary(admin('platform'));
      expect(all.scope).toBe('platform');
      expect(sqlOf(prisma.$queryRaw.mock.calls[0]).text).not.toContain('s.school_id IN');

      prisma.$queryRaw
        .mockReset()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([]);
      await service.getSummary(admin('platform'), { schoolId: 'school-z', range: '12m' });
      const one = sqlOf(prisma.$queryRaw.mock.calls[0]);
      expect(one.text).toContain('s.school_id IN');
      expect(JSON.stringify(one.values)).toContain('school-z');
      expect(one.text).toContain('%Y-%m');
    });

    it('reads the 95th percentile at rank ceil(0.95 n)', async () => {
      const res = await service.getSummary(admin('school'));
      const p95 = sqlOf(prisma.$queryRaw.mock.calls[2]);
      expect(p95.text).toContain('ORDER BY m.latency_total_ms ASC');
      // n = 20: rank 19, offset 18.
      expect(p95.values.at(-1)).toBe(18);
      expect(res.totals).toMatchObject({ requests: 20, errors: 1, p95LatencyMs: 2400, avgLatencyMs: 1000 });
    });

    it('does not look for a percentile without requests', async () => {
      prisma.$queryRaw.mockReset().mockResolvedValueOnce([]).mockResolvedValueOnce([]);
      const res = await service.getSummary(admin('school'));
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
      expect(res.totals.p95LatencyMs).toBeNull();
    });
  });
});
