import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { describe, expect, it } from 'vitest';
import { AskQuestionDto } from './ask-question.dto.js';

const SPACE = '123e4567-e89b-42d3-a456-426614174011';

/** Validates like the global ValidationPipe (whitelist + forbidNonWhitelisted + transform). */
function check(body: Record<string, unknown>) {
  const dto = plainToInstance(AskQuestionDto, body);
  const errors = validateSync(dto, { whitelist: true, forbidNonWhitelisted: true });
  return { dto, fields: errors.map((e) => e.property) };
}

const messages = (body: Record<string, unknown>) =>
  validateSync(plainToInstance(AskQuestionDto, body)).flatMap((e) => Object.values(e.constraints ?? {}));

describe('AskQuestionDto (#119, #266)', () => {
  it('accepts a question, trimmed', () => {
    const { dto, fields } = check({ question: '  How does backpropagation work?  ' });
    expect(fields).toEqual([]);
    expect(dto.question).toBe('How does backpropagation work?');
  });

  it('counts the length once the question is cleaned', () => {
    const { dto, fields } = check({ question: `${'x'.repeat(2000)}${' '.repeat(500)}${'y'.repeat(1999)}` });
    expect(fields).toEqual([]);
    expect(dto.question).toHaveLength(4000);
  });

  it.each([
    [{ question: '  ' }, 'The question is empty'],
    [{ question: 'x'.repeat(4001) }, 'The question is too long: 4000 characters at most'],
    [{ question: 'a\u0000b' }, 'The question must be plain text: files and binary content are not accepted'],
    [{ question: '\u200Bdata:image/png;base64,iVBORw0KGgo=' }, 'The question must be plain text: files and binary content are not accepted'],
  ])('says why it refuses %j', (body, message) => {
    expect(messages(body)).toEqual([message]);
  });

  it('accepts up to 10 different spaces', () => {
    const spaces = Array.from({ length: 10 }, (_, i) => `123e4567-e89b-42d3-a456-4266141740${String(i).padStart(2, '0')}`);
    expect(check({ question: 'Q', spaceIds: spaces }).fields).toEqual([]);
    expect(check({ question: 'Q', spaceIds: [] }).fields).toEqual([]);
  });

  it.each([
    ['no question', {}],
    ['an empty question', { question: '   ' }],
    ['a question that is not text', { question: 42 }],
    ['a question over 4000 characters', { question: 'x'.repeat(4001) }],
    ['a question of invisible characters only', { question: ' \u200B\uFEFF\u202E ' }],
    ['a binary question', { question: '%PDF-1.7\u0000\u0001' }],
  ])('refuses %s', (_label, body) => {
    expect(check(body).fields).toContain('question');
  });

  it.each([
    ['spaceIds that is not a list', { spaceIds: SPACE }],
    ['an invalid space id', { spaceIds: ['abc'] }],
    ['the same space twice', { spaceIds: [SPACE, SPACE] }],
    ['more than 10 spaces', { spaceIds: Array.from({ length: 11 }, () => SPACE) }],
  ])('refuses %s', (_label, body) => {
    expect(check({ question: 'Q', ...body }).fields).toContain('spaceIds');
  });

  it('compares space ids without case: the same space in two cases is a repeat', () => {
    const upper = SPACE.toUpperCase();
    expect(check({ question: 'Q', spaceIds: [SPACE, upper] }).fields).toContain('spaceIds');
    const { dto, fields } = check({ question: 'Q', spaceIds: [upper] });
    expect(fields).toEqual([]);
    expect(dto.spaceIds).toEqual([SPACE]);
  });

  it.each(['role', 'content', 'modelUsed', 'parameters', 'conversationId'])(
    'refuses %s: the client never chooses it',
    (field) => {
      expect(check({ question: 'Q', [field]: 'assistant' }).fields).toEqual([field]);
    },
  );
});
describe('AskQuestionDto client request id (#289)', () => {
  it('accepts an optional UUID, lowercased', () => {
    const { dto, fields } = check({ question: 'Q', clientRequestId: ' 123E4567-E89B-42D3-A456-426614174099 ' });
    expect(fields).toEqual([]);
    expect(dto.clientRequestId).toBe('123e4567-e89b-42d3-a456-426614174099');
    expect(check({ question: 'Q' }).fields).toEqual([]);
  });

  it.each([['not-a-uuid'], [42], ['']])('refuses %j', (value) => {
    expect(check({ question: 'Q', clientRequestId: value }).fields).toEqual(['clientRequestId']);
  });
});
