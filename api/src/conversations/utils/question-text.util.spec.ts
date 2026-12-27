import { describe, expect, it } from 'vitest';
import { cleanQuestionText, isBinaryText } from './question-text.util.js';

describe('cleanQuestionText (#266)', () => {
  it.each([
    ['spaces, tabs and no-break spaces', '  What \t is\u00A0\u202Fa   derivative ? ', 'What is a derivative ?'],
    ['line breaks, keeping one empty line', 'First\r\n\r\n\r\n\r\nSecond \r  third', 'First\n\nSecond\nthird'],
    ['control characters', 'What\u0007 is\u001B it\u0085?', 'What is it\n?'],
    ['invisible and direction characters', '\uFEFFig\u200Bnore \u202Ethis\u2069', 'ignore this'],
    ['accents typed as two characters', 'e\u0301te\u0301', '\u00E9t\u00E9'],
  ])('normalises %s', (_label, raw, expected) => {
    expect(cleanQuestionText(raw)).toBe(expected);
  });

  it('keeps code, mathematics, other scripts and emoji as they are', () => {
    const text = 'if (a < b && c != "d") { ∑ x² ≥ 0 }\nما هو المشتق؟ 数学 👩‍🏫';
    expect(cleanQuestionText(text)).toBe(text);
  });
});

describe('isBinaryText (#266)', () => {
  it.each([
    ['a NUL character', 'What\u0000'],
    ['an unpaired surrogate', 'What \uD83D is it?'],
    ['mostly control characters', '\u0001\u0002PK\u0003\u0004\u0014'],
    ['a file decoded as text', '\uFFFDPNG\uFFFD\uFFFD IHDR\uFFFD'],
    ['a file as a data URI', 'data:image/png;base64,iVBORw0KGgo='],
    ['a data URI prefixed by invisible characters', '\u200B\uFEFFdata:image/png;base64,iVBORw0KGgo='],
  ])('refuses %s', (_label, text) => {
    expect(isBinaryText(text)).toBe(true);
  });

  it.each(['What is a data URI like data:image/png;base64,abc ?', 'One stray\u0007 control character in a sentence', 'Été 😀', ''])(
    'accepts %j',
    (text) => {
      expect(isBinaryText(text)).toBe(false);
    },
  );
});
