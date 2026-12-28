import { describe, expect, it } from 'vitest';
import { normalizeRollingSummary, omitRollingSummary, selectRollingSummaryToStore } from './rolling-summary.util.js';

describe('normalizeRollingSummary (#251)', () => {
  it('trims, and cuts to the 4000 characters of the RAG contract', () => {
    expect(normalizeRollingSummary('  hello  ')).toBe('hello');
    expect(normalizeRollingSummary('a'.repeat(4500))).toHaveLength(4000);
  });

  it('returns null for blank or non-string values', () => {
    for (const value of ['', '   ', null, undefined, 42, {}, ['x']]) {
      expect(normalizeRollingSummary(value)).toBeNull();
    }
  });
});

describe('selectRollingSummaryToStore (#251)', () => {
  it('keeps a refreshed summary', () => {
    expect(selectRollingSummaryToStore({ rollingSummary: ' new ', rollingSummaryUpdated: true }, 'old')).toBe('new');
  });

  it('never writes back an echo of what was sent', () => {
    expect(selectRollingSummaryToStore({ rollingSummary: 'old', rollingSummaryUpdated: false }, 'old')).toBeNull();
    expect(selectRollingSummaryToStore({ rollingSummary: 'other', rollingSummaryUpdated: false }, 'old')).toBeNull();
  });

  it('leaves the stored value alone when the answer has no summary', () => {
    expect(selectRollingSummaryToStore({ rollingSummaryUpdated: false }, 'old')).toBeNull();
    expect(selectRollingSummaryToStore({}, 'old')).toBeNull();
    expect(selectRollingSummaryToStore(null, 'old')).toBeNull();
    expect(selectRollingSummaryToStore(undefined, null)).toBeNull();
    expect(selectRollingSummaryToStore({ rollingSummary: '   ', rollingSummaryUpdated: true }, 'old')).toBeNull();
  });

  it('without the flag, keeps a summary only when it differs from the one sent', () => {
    expect(selectRollingSummaryToStore({ rollingSummary: 'fresh' }, 'old')).toBe('fresh');
    expect(selectRollingSummaryToStore({ rollingSummary: 'old' }, ' old ')).toBeNull();
    expect(selectRollingSummaryToStore({ rollingSummary: 'first' }, null)).toBe('first');
  });

  it('cuts a too long summary to the contract limit', () => {
    expect(selectRollingSummaryToStore({ rollingSummary: 'b'.repeat(5000), rollingSummaryUpdated: true }, null)).toHaveLength(4000);
  });
});

describe('omitRollingSummary (#251)', () => {
  it('removes the summary and keeps the other parameters', () => {
    expect(omitRollingSummary({ rollingSummary: 'secret', rollingSummaryUpdated: true, temperature: 0.2 })).toEqual({
      rollingSummaryUpdated: true,
      temperature: 0.2,
    });
  });

  it('returns null for no parameters', () => {
    expect(omitRollingSummary(null)).toBeNull();
    expect(omitRollingSummary(undefined)).toBeNull();
  });
});
