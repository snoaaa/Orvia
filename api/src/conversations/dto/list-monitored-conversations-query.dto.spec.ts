import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { describe, expect, it } from 'vitest';
import { ListMonitoredConversationsQueryDto } from './list-monitored-conversations-query.dto.js';

/** Validates like the global ValidationPipe (whitelist + forbidNonWhitelisted + transform). */
const check = (query: Record<string, unknown>) => {
  const dto = plainToInstance(ListMonitoredConversationsQueryDto, query);
  return { dto, fields: validateSync(dto, { whitelist: true, forbidNonWhitelisted: true }).map((e) => e.property) };
};

describe('ListMonitoredConversationsQueryDto (#129)', () => {
  it('accepts every filter, trimmed and typed', () => {
    const { dto, fields } = check({
      page: '2',
      limit: '25',
      schoolId: '123e4567-e89b-42d3-a456-426614174001',
      user: '  dupont ',
      from: '2026-11-01',
      to: '2026-11-30T18:00:00Z',
      reported: 'true',
    });
    expect(fields).toEqual([]);
    expect(dto).toMatchObject({ page: 2, limit: 25, user: 'dupont', reported: true });
    expect(check({ reported: 'false' }).dto.reported).toBe(false);
    expect(check({ schoolId: '00000000-0000-0000-0000-000000000001' }).fields).toEqual([]);
  });

  it.each([
    ['an invalid school id', { schoolId: 'abc' }, 'schoolId'],
    ['an empty user search', { user: '  ' }, 'user'],
    ['an invalid date', { from: 'yesterday' }, 'from'],
    ['reported that is not true or false', { reported: 'yes' }, 'reported'],
    ['a limit over 100', { limit: '101' }, 'limit'],
    ['an unknown filter', { title: 'x' }, 'title'],
  ])('refuses %s', (_label, query, field) => {
    expect(check(query).fields).toContain(field);
  });
});
