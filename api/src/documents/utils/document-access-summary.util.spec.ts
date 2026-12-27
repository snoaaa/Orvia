import { describe, expect, it } from 'vitest';
import { accessSummaryOf } from './document-access-summary.util.js';

const rule = (targetType: string, over: object = {}) =>
  ({ targetType, schoolId: 's1', school: { name: 'School A' }, role: null, group: null, user: null, ...over }) as never;

describe('accessSummaryOf (#277)', () => {
  it('names every kind of target', () => {
    const rules = [
      rule('school'),
      rule('role', { role: { name: 'STAFF' } }),
      rule('class', { group: { name: '6e A', deletedAt: null } }),
      rule('group', { group: { name: 'Robotics', deletedAt: null } }),
      rule('user', { user: { fullName: 'Awa Diallo', assignments: [{ schoolId: 's1' }] } }),
    ];
    expect(accessSummaryOf(rules, true)).toEqual({
      readable: true,
      targets: [
        { type: 'school', name: 'School A' },
        { type: 'role', name: 'STAFF' },
        { type: 'class', name: '6e A' },
        { type: 'group', name: 'Robotics' },
        { type: 'user', name: 'Awa Diallo' },
      ],
    });
  });

  it('leaves out a deleted group and a person who left the school, who can no longer read the document', () => {
    const rules = [
      rule('class', { group: { name: '6e A', deletedAt: new Date() } }),
      rule('user', { user: { fullName: 'Left', assignments: [] } }),
      rule('user', { user: { fullName: 'Moved', assignments: [{ schoolId: 's2' }] } }),
    ];
    expect(accessSummaryOf(rules, true).targets).toEqual([]);
  });

  it('a draft has no target, and an unprocessed document is not readable', () => {
    expect(accessSummaryOf([], false)).toEqual({ readable: false, targets: [] });
  });
});
