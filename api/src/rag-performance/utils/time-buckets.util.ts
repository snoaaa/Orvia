import { Prisma } from '@prisma/client';
import type { OverviewRange } from '../../overview/dto/overview-query.dto.js';

/** Oldest → newest UTC bucket labels: `YYYY-MM-DD` for 7d/30d, `YYYY-MM` for 12m. */
export function buildRagBuckets(range: OverviewRange, now: Date = new Date()): string[] {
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

/** UTC start timestamp of the first bucket in a range window. */
export function ragBucketStart(firstBucket: string, range: OverviewRange): Date {
  return new Date(range === '12m' ? `${firstBucket}-01T00:00:00.000Z` : `${firstBucket}T00:00:00.000Z`);
}

/** MySQL DATE_FORMAT SQL fragment matching `buildRagBuckets`. */
export function ragBucketSql(range: OverviewRange, column: string): Prisma.Sql {
  const format = range === '12m' ? '%Y-%m' : '%Y-%m-%d';
  return Prisma.raw(`DATE_FORMAT(${column}, '${format}')`);
}
