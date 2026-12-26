import { describe, expect, it } from 'vitest';
import { grantsPermission } from './permission-rules.util.js';

describe('grantsPermission (#276)', () => {
  it.each([
    [['documents:read'], 'documents:read', true],
    [['documents:read'], 'spaces:read', false],
    [['*'], 'system:manage', true],
    [[], 'documents:manage', false],
    // Document management, under either name, includes every document and space right...
    [['documents.manage'], 'documents:manage', true],
    [['documents:manage'], 'documents.manage', true],
    [['documents:manage'], 'documents:delete', true],
    [['documents:manage'], 'spaces:create', true],
    // ...but nothing else, not even reading.
    [['documents:manage'], 'documents:read', false],
    [['documents:manage'], 'users:read', false],
    // No narrower right includes document management, nor another right.
    [['documents:update', 'documents:delete', 'documents:publish'], 'documents:manage', false],
    [['documents:access.manage', 'documents:manage_access'], 'documents:manage', false],
    [['spaces:create', 'spaces:manage'], 'documents:manage', false],
    [['spaces:update'], 'spaces:create', false],
  ] as [string[], string, boolean][])('%j allows %s: %s', (held, required, expected) => {
    expect(grantsPermission(held, required)).toBe(expected);
  });
});
