import { describe, expect, it } from 'vitest';
import { SseParser } from './sse-parser.js';

const parseAll = (chunks: string[]) => {
  const parser = new SseParser();
  return chunks.flatMap((chunk) => parser.push(chunk));
};

describe('SseParser (#258)', () => {
  it('parses frames with an event name and JSON data', () => {
    expect(parseAll(['event: delta\ndata: {"index":0,"delta":"Hel"}\n\nevent: final\ndata: {"a":1}\n\n'])).toEqual([
      { event: 'delta', data: '{"index":0,"delta":"Hel"}' },
      { event: 'final', data: '{"a":1}' },
    ]);
  });

  it('gives the same frames whatever the chunking, even one character at a time', () => {
    const text = 'event: delta\ndata: one\n\n: keep-alive\n\nevent: final\ndata: two\n\n';
    const whole = parseAll([text]);
    expect(whole).toHaveLength(2);
    expect(parseAll(text.split(''))).toEqual(whole);
    expect(parseAll([text.slice(0, 17), text.slice(17, 40), text.slice(40)])).toEqual(whole);
  });

  it('handles CRLF and CR line endings, also split between chunks', () => {
    expect(parseAll(['event: delta\r\ndata: a\r\n\r\n'])).toEqual([{ event: 'delta', data: 'a' }]);
    expect(parseAll(['event: delta\rdata: b\r\r'])).toEqual([{ event: 'delta', data: 'b' }]);
    expect(parseAll(['event: delta\r', '\ndata: c\r', '\n\r', '\n'])).toEqual([{ event: 'delta', data: 'c' }]);
  });

  it('joins several data lines with a line feed and keeps colons in values', () => {
    expect(parseAll(['data: line 1\ndata: line 2: with colon\n\n'])).toEqual([
      { event: 'message', data: 'line 1\nline 2: with colon' },
    ]);
  });

  it('ignores comments, ids, retry hints and frames without data', () => {
    expect(parseAll([': ping\n\nid: 7\nretry: 100\n\nevent: x\n\nevent: delta\ndata: ok\n\n'])).toEqual([
      { event: 'delta', data: 'ok' },
    ]);
  });

  it('does not deliver a frame the stream ended in the middle of', () => {
    const parser = new SseParser();
    expect(parser.push('event: final\ndata: {"cut":')).toEqual([]);
    parser.end();
    expect(parser.push('event: delta\ndata: fresh\n\n')).toEqual([{ event: 'delta', data: 'fresh' }]);
  });

  it('accepts a value without the optional space after the colon', () => {
    expect(parseAll(['event:delta\ndata:no-space\n\n'])).toEqual([{ event: 'delta', data: 'no-space' }]);
  });
});
