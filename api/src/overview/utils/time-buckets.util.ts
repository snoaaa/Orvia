import { Prisma } from '@prisma/client';
import type { OverviewRange } from '../dto/overview-query.dto.js';

/** Oldest → newest bucket labels: `YYYY-MM-DD` for 7d/30d, `YYYY-MM` for 12m (UTC). */
export function buildBuckets(range: OverviewRange, now: Date = new Date()): string[] {
  if (range === '12m') {
    return Array.from({ length: 12 }, (_, index) => {
      const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (11 - index), 1));
      return date.toISOString().slice(0, 7);
    });
  }
  const days = range === '30d' ? 30 : 7;
  return Array.from({ length: days }, (_, index) => {
    const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - (days - 1 - index)));
    return date.toISOString().slice(0, 10);
  });
}

/** Start of the first bucket, so the queries fetch exactly the visible window. */
export function bucketStart(firstBucket: string, range: OverviewRange): Date {
  return new Date(range === '12m' ? `${firstBucket}-01T00:00:00.000Z` : `${firstBucket}T00:00:00.000Z`);
}

/** SQL expression giving the bucket label of `column` (a DATETIME), matching `buildBuckets`. */
export function bucketSql(range: OverviewRange, column: string): Prisma.Sql {
  return Prisma.raw(range === '12m' ? `DATE_FORMAT(${column}, '%Y-%m')` : `DATE_FORMAT(${column}, '%Y-%m-%d')`);
}
