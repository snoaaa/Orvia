import { EventEmitter } from 'node:events';
import type { Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import type { MessageEntity } from '../entities/index.js';
import {
  AnswerStreamChannel,
  pipeAnswerStream,
  toSseFrame,
  type AnswerStreamEvent,
  type AnswerStreamSession,
} from './answer-stream.util.js';

const collect = async (source: AsyncIterable<AnswerStreamEvent>) => {
  const events: AnswerStreamEvent[] = [];
  for await (const event of source) events.push(event);
  return events;
};

const message = { id: 'm1', content: 'Done.' } as unknown as MessageEntity;

describe('AnswerStreamChannel (#258)', () => {
  it('delivers events in order, also those pushed before and while the consumer reads, then ends on close', async () => {
    const channel = new AnswerStreamChannel();
    channel.push({ type: 'delta', index: 0, text: 'a' });
    const reading = collect(channel);
    channel.push({ type: 'delta', index: 1, text: 'b' });
    await new Promise((resolve) => setTimeout(resolve, 5));
    channel.push({ type: 'final', message, replacedText: false });
    channel.close();
    expect((await reading).map((e) => e.type)).toEqual(['delta', 'delta', 'final']);
  });

  it('drops what was queued and everything pushed after a detach', async () => {
    const channel = new AnswerStreamChannel();
    channel.push({ type: 'delta', index: 0, text: 'a' });
    channel.detach();
    channel.push({ type: 'delta', index: 1, text: 'b' });
    expect(channel.isDetached).toBe(true);
    expect(await collect(channel)).toEqual([]);
  });

  it('wakes a consumer waiting for an event when it is detached', async () => {
    const channel = new AnswerStreamChannel();
    const reading = collect(channel);
    await new Promise((resolve) => setTimeout(resolve, 5));
    channel.detach();
    expect(await reading).toEqual([]);
  });
});

describe('toSseFrame (#258)', () => {
  it('names the event and keeps the data on one line', () => {
    expect(toSseFrame({ type: 'delta', index: 2, text: 'line 1\nline 2' })).toBe(
      'event: delta\ndata: {"index":2,"text":"line 1\\nline 2"}\n\n',
    );
    expect(toSseFrame({ type: 'error', code: 'RAG_TIMEOUT', message: 'Too slow', retryable: true })).toBe(
      'event: error\ndata: {"code":"RAG_TIMEOUT","message":"Too slow","retryable":true}\n\n',
    );
    const final = toSseFrame({ type: 'final', message, replacedText: true });
    expect(final.startsWith('event: final\ndata: {"message":{"id":"m1","content":"Done."},"replacedText":true}')).toBe(true);
  });
});

function fakeHttp() {
  const req = new EventEmitter() as unknown as Request;
  const res = new EventEmitter() as unknown as Response & { written: string[]; headers: Record<string, string> };
  const state = { writableEnded: false, destroyed: false, statusCode: 0, ended: false };
  res.written = [];
  res.headers = {};
  Object.defineProperties(res, {
    writableEnded: { get: () => state.writableEnded },
    destroyed: { get: () => state.destroyed },
  });
  res.status = ((code: number) => {
    state.statusCode = code;
    return res;
  }) as Response['status'];
  res.setHeader = ((name: string, value: string) => {
    res.headers[name.toLowerCase()] = value;
    return res;
  }) as Response['setHeader'];
  const flushHeaders = vi.fn();
  res.flushHeaders = flushHeaders as unknown as Response['flushHeaders'];
  res.write = vi.fn((text: string) => {
    res.written.push(text);
    return true;
  }) as unknown as Response['write'];
  const end = vi.fn(() => {
    state.writableEnded = true;
    state.ended = true;
    return res;
  });
  res.end = end as unknown as Response['end'];
  return { req, res, state, flushHeaders, end, closeConnection: () => { state.destroyed = true; res.emit('close'); } };
}

function sessionOf(channel: AnswerStreamChannel): AnswerStreamSession {
  return {
    conversationId: 'c1',
    messageId: 'm1',
    userMessageId: 'u1',
    events: channel,
    detach: () => channel.detach(),
  };
}

describe('pipeAnswerStream (#258)', () => {
  it('writes the SSE headers, start, the events, and ends the response', async () => {
    const { req, res, state, flushHeaders } = fakeHttp();
    const channel = new AnswerStreamChannel();
    channel.push({ type: 'delta', index: 0, text: 'Hi' });
    channel.push({ type: 'final', message, replacedText: false });
    channel.close();

    await pipeAnswerStream(req, res, sessionOf(channel));

    expect(state.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('text/event-stream; charset=utf-8');
    expect(res.headers['cache-control']).toBe('no-cache, no-transform');
    expect(res.headers['x-accel-buffering']).toBe('no');
    expect(res.headers.connection).toBe('keep-alive');
    expect(flushHeaders).toHaveBeenCalled();
    expect(res.written.map((chunk) => chunk.split('\n')[0])).toEqual(['event: start', 'event: delta', 'event: final']);
    expect(res.written[0]).toContain('"messageId":"m1"');
    expect(state.ended).toBe(true);
  });

  it('writes nothing after the client disconnects and detaches the session', async () => {
    const { req, res, end, closeConnection } = fakeHttp();
    const channel = new AnswerStreamChannel();
    const piping = pipeAnswerStream(req, res, sessionOf(channel));
    channel.push({ type: 'delta', index: 0, text: 'first' });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const writtenBefore = res.written.length;
    expect(res.written.some((chunk) => chunk.includes('first'))).toBe(true);

    closeConnection();
    channel.push({ type: 'delta', index: 1, text: 'late' });
    channel.push({ type: 'final', message, replacedText: false });
    channel.close();
    await piping;

    expect(channel.isDetached).toBe(true);
    expect(res.written).toHaveLength(writtenBefore);
    expect(end).not.toHaveBeenCalled();
  });

  it('sends keep-alive comments while the answer is not ready, and stops them at the end', async () => {
    const { req, res } = fakeHttp();
    const channel = new AnswerStreamChannel();
    const piping = pipeAnswerStream(req, res, sessionOf(channel), { keepAliveMs: 10 });
    await new Promise((resolve) => setTimeout(resolve, 200));
    channel.close();
    await piping;
    const comments = res.written.filter((chunk) => chunk === ': keep-alive\n\n').length;
    expect(comments).toBeGreaterThanOrEqual(2);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(res.written.filter((chunk) => chunk === ': keep-alive\n\n')).toHaveLength(comments);
  });

  it('waits for the socket to drain before writing more to a slow reader', async () => {
    const { req, res } = fakeHttp();
    let blocked = true;
    (res.write as unknown as ReturnType<typeof vi.fn>).mockImplementation((text: string) => {
      res.written.push(text);
      return !(blocked && text.startsWith('event: delta'));
    });
    const channel = new AnswerStreamChannel();
    channel.push({ type: 'delta', index: 0, text: 'a' });
    channel.push({ type: 'delta', index: 1, text: 'b' });
    channel.close();
    const piping = pipeAnswerStream(req, res, sessionOf(channel));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(res.written.filter((chunk) => chunk.startsWith('event: delta'))).toHaveLength(1);
    blocked = false;
    res.emit('drain');
    await piping;
    expect(res.written.filter((chunk) => chunk.startsWith('event: delta'))).toHaveLength(2);
  });

  it('detaches without writing headers when the response is already destroyed', async () => {
    const { req, res, state, flushHeaders } = fakeHttp();
    state.destroyed = true;
    const channel = new AnswerStreamChannel();
    channel.push({ type: 'delta', index: 0, text: 'ignored' });

    await pipeAnswerStream(req, res, sessionOf(channel));

    expect(channel.isDetached).toBe(true);
    expect(flushHeaders).not.toHaveBeenCalled();
    expect(res.written).toEqual([]);
  });

  it('detaches and stops waiting on drain when the socket errors or write throws', async () => {
    const { req, res } = fakeHttp();
    (res.write as unknown as ReturnType<typeof vi.fn>).mockImplementation((text: string) => {
      res.written.push(text);
      return !text.startsWith('event: delta');
    });
    const channel = new AnswerStreamChannel();
    channel.push({ type: 'delta', index: 0, text: 'a' });
    channel.push({ type: 'delta', index: 1, text: 'b' });
    const piping = pipeAnswerStream(req, res, sessionOf(channel));
    await new Promise((resolve) => setTimeout(resolve, 10));

    res.emit('error', new Error('EPIPE'));
    channel.close();
    await piping;

    expect(channel.isDetached).toBe(true);
    expect(res.written.filter((chunk) => chunk.startsWith('event: delta'))).toHaveLength(1);
  });
});
