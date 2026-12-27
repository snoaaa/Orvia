import { applyDecorators } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { IsNotEmpty, IsString, MaxLength, Validate, ValidatorConstraint, type ValidatorConstraintInterface } from 'class-validator';

export const QUESTION_MAX_LENGTH = 4000;

/** Above this share of control or replacement characters, a text is a file read as text, not a question. */
const BINARY_CHARACTERS_RATIO = 0.1;

// Control characters are the very subject of these patterns.
/* oxlint-disable no-control-regex */
const LINE_BREAKS = /\r\n?|[\v\f\u0085\u2028\u2029]/g;
const UNREADABLE = /[\u0000-\u0008\u000E-\u001F\u007F-\u009F\uFFFD]/g;
// Zero-width characters, byte order marks and direction overrides: invisible, they can hide or reorder text.
// The zero-width joiners (U+200C, U+200D) stay: emoji and several scripts need them.
const INVISIBLE = /[\u00AD\u200B\u2060-\u2064\u202A-\u202E\u2066-\u2069\uFEFF]/g;
/* oxlint-enable no-control-regex */
const UNPAIRED_SURROGATE = /\p{Surrogate}/u;
const DATA_URI = /^\s*data:[\w.+-]+\/[\w.+-]+(;[\w=.+-]+)*;base64,/i;

/** True for something that is not text: NUL or unpaired surrogates, mostly unreadable characters, an embedded file. */
export function isBinaryText(text: string): boolean {
  if (text.includes('\0') || UNPAIRED_SURROGATE.test(text) || DATA_URI.test(text.replace(INVISIBLE, ''))) return true;
  const unreadable = text.match(UNREADABLE)?.length ?? 0;
  return unreadable > text.length * BINARY_CHARACTERS_RATIO;
}

/**
 * The text as it is stored and sent to the RAG: composed accents (NFC), no control or invisible characters, single
 * spaces, no spaces around lines and at most one empty line in a row.
 */
export function cleanQuestionText(text: string): string {
  return text
    .normalize('NFC')
    .replace(LINE_BREAKS, '\n')
    .replace(UNREADABLE, '')
    .replace(INVISIBLE, '')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

@ValidatorConstraint({ name: 'isReadableText' })
class IsReadableText implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    return typeof value !== 'string' || !isBinaryText(value);
  }

  defaultMessage(): string {
    return 'The question must be plain text: files and binary content are not accepted';
  }
}

/** A question sent by a client (#266): cleaned, then refused when it is empty, too long or not text. */
export function IsQuestionText(): PropertyDecorator {
  return applyDecorators(
    // Binary content is left as it is, for IsReadableText to refuse it instead of storing what remains of it.
    Transform(({ value }) => (typeof value === 'string' && !isBinaryText(value) ? cleanQuestionText(value) : value)),
    IsString({ message: 'The question must be a text' }),
    IsNotEmpty({ message: 'The question is empty' }),
    MaxLength(QUESTION_MAX_LENGTH, { message: `The question is too long: ${QUESTION_MAX_LENGTH} characters at most` }),
    Validate(IsReadableText),
  );
}
