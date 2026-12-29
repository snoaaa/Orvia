import { describe, expect, it } from 'vitest';
import { decodeSyncCursor, encodeSyncCursor, type SyncCursor } from './sync-cursor.util.js';

const raw = (value: unknown) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');

describe('sync cursor (#284)', () => {
  it.each<SyncCursor>([
    { feedId: 'feed', from: 0 },
    { feedId: 'feed', from: 12, page: { to: 40, type: 'message', id: 'm-1' } },
  ])('reads back what it wrote: %j', (cursor) => {
    const text = encodeSyncCursor(cursor);
    expect(text).toMatch(/^[\w-]+$/);
    expect(decodeSyncCursor(text)).toEqual(cursor);
  });

  it.each([
    ['not base64 JSON', 'hello'],
    ['not a list', raw({ feedId: 'feed', from: 1 })],
    ['too short', raw(['feed'])],
    ['negative number', raw(['feed', -1])],
    ['fraction', raw(['feed', 1.5])],
    ['text number', raw(['feed', '1'])],
    ['end before start', raw(['feed', 5, 4, 0, 'id'])],
    ['unknown type', raw(['feed', 1, 4, 99, 'id'])],
    ['no id', raw(['feed', 1, 4, 0, ''])],
    ['object as id', raw(['feed', 1, 4, 0, { not: 'x' }])],
  ])('refuses a cursor that is %s', (_name, text) => {
    expect(decodeSyncCursor(text)).toBeNull();
  });
});
