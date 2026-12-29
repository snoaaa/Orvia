import { describe, expect, it } from 'vitest';
import { isMobileViewableMime, mapWithConcurrency, summarizeOfflineEstimate, type OfflineEstimateDocument } from './offline-estimate.util.js';

const doc = (id: string, spaceId: string, spaceName: string, sizeBytes: number | null, mimeType = 'application/pdf'): OfflineEstimateDocument => ({
  documentId: id,
  spaceId,
  spaceName,
  title: id,
  versionId: `v-${id}`,
  versionNo: 1,
  mimeType,
  sizeBytes,
});

describe('summarizeOfflineEstimate (#287)', () => {
  it('sums the sizes per space and sorts by name', () => {
    const totals = summarizeOfflineEstimate([doc('a', 's2', 'Physics', 100), doc('b', 's1', 'Maths', 40), doc('c', 's1', 'Maths', 60)]);
    expect(totals).toEqual([
      { spaceId: 's1', spaceName: 'Maths', documentCount: 2, totalBytes: 100, unknownSizeCount: 0, viewableCount: 2, viewableBytes: 100, viewableUnknownSizeCount: 0 },
      { spaceId: 's2', spaceName: 'Physics', documentCount: 1, totalBytes: 100, unknownSizeCount: 0, viewableCount: 1, viewableBytes: 100, viewableUnknownSizeCount: 0 },
    ]);
  });

  it('counts documents whose size is unknown without adding them to the total', () => {
    const [total] = summarizeOfflineEstimate([doc('a', 's1', 'Maths', 10), doc('b', 's1', 'Maths', null)]);
    expect(total).toMatchObject({ documentCount: 2, totalBytes: 10, unknownSizeCount: 1 });
  });

  it('also totals the PDF and image files alone, which are what the mobile app keeps', () => {
    const word = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    const [total] = summarizeOfflineEstimate([
      doc('a', 's1', 'Maths', 100),
      doc('b', 's1', 'Maths', 40, 'image/png'),
      doc('c', 's1', 'Maths', 5000, word),
      doc('d', 's1', 'Maths', null, 'image/jpeg'),
      doc('e', 's1', 'Maths', null, word),
    ]);
    expect(total).toMatchObject({
      documentCount: 5,
      totalBytes: 5140,
      unknownSizeCount: 2,
      viewableCount: 3,
      viewableBytes: 140,
      viewableUnknownSizeCount: 1,
    });
  });

  it('knows which formats the mobile viewer opens', () => {
    expect(isMobileViewableMime('application/pdf')).toBe(true);
    expect(isMobileViewableMime('image/webp; charset=binary')).toBe(true);
    expect(isMobileViewableMime('text/plain')).toBe(false);
    expect(isMobileViewableMime('application/msword')).toBe(false);
  });

  it('returns nothing for no documents', () => {
    expect(summarizeOfflineEstimate([])).toEqual([]);
  });
});

describe('mapWithConcurrency (#287)', () => {
  it('keeps the order of the results and never exceeds the limit', async () => {
    let running = 0;
    let peak = 0;
    const results = await mapWithConcurrency([5, 1, 4, 2, 3, 6], 2, async (n) => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, n));
      running -= 1;
      return n * 10;
    });
    expect(results).toEqual([50, 10, 40, 20, 30, 60]);
    expect(peak).toBeLessThanOrEqual(2);
  });

  it('handles an empty list', async () => {
    expect(await mapWithConcurrency([], 4, async (n: number) => n)).toEqual([]);
  });
});
