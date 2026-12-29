import type { Request, Response } from 'express';
import type { MessageEntity } from '../entities/index.js';

/**
 * What the apps receive on `POST /conversations/:id/messages/stream` (#258). `start` is written by the route
 * itself; the generation produces the rest through an {@link AnswerStreamChannel}.
 */
export type AnswerStreamEvent =
  | { type: 'delta'; index: number; text: string }
  | { type: 'final'; message: MessageEntity; replacedText: boolean }
  | { type: 'error'; code: string; message: string; retryable: boolean };

/** A started streamed question: what `start` carries, the events to relay, and how to stop relaying them. */
export interface AnswerStreamSession {
  conversationId: string;
  messageId: string;
  userMessageId: string;
  events: AsyncIterable<AnswerStreamEvent>;
  /** The client is gone: stop buffering. The generation itself is not affected and is still stored. */
  detach(): void;
}

/**
 * A single-consumer queue between the generation (producer) and the HTTP response (consumer). Once detached,
 * pushes are dropped, so nothing is buffered, or written, for a client that has gone away.
 */
export class AnswerStreamChannel implements AsyncIterable<AnswerStreamEvent> {
  private readonly queue: AnswerStreamEvent[] = [];
  private wake: (() => void) | null = null;
  private closed = false;
  private detached = false;

  push(event: AnswerStreamEvent): void {
    if (this.closed || this.detached) return;
    this.queue.push(event);
    this.notify();
  }

  /** No more events: the consumer finishes after reading what is queued. */
  close(): void {
    this.closed = true;
    this.notify();
  }

  detach(): void {
    this.detached = true;
    this.queue.length = 0;
    this.notify();
  }

  get isDetached(): boolean {
    return this.detached;
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<AnswerStreamEvent, void, void> {
    for (;;) {
      if (this.detached) return;
      const next = this.queue.shift();
      if (next) {
        yield next;
        continue;
      }
      if (this.closed) return;
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }
  }

  private notify(): void {
    const wake = this.wake;
    this.wake = null;
    wake?.();
  }
}

/** One SSE frame: `event:` and a single-line JSON `data:`. */
export function formatSseFrame(event: string, payload: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
}

/** Event name and payload as the apps see them (the `final` message is exactly what polling returns). */
export function toSseFrame(event: AnswerStreamEvent): string {
  switch (event.type) {
    case 'delta':
      return formatSseFrame('delta', { index: event.index, text: event.text });
    case 'final':
      return formatSseFrame('final', { message: event.message, replacedText: event.replacedText });
    case 'error':
      return formatSseFrame('error', { code: event.code, message: event.message, retryable: event.retryable });
  }
}

export const SSE_KEEP_ALIVE_MS = 15_000;

/**
 * Writes the session to the response as Server-Sent Events and resolves when the stream is over or the client has
 * left. Headers: `X-Accel-Buffering: no` and `Cache-Control: no-transform` keep proxies from buffering or
 * compressing it. Nothing is ever written to a closed response; a disconnect only detaches the session.
 */
export async function pipeAnswerStream(
  req: Request,
  res: Response,
  session: AnswerStreamSession,
  options: { keepAliveMs?: number } = {},
): Promise<void> {
  if (res.destroyed || res.writableEnded || res.socket?.destroyed) {
    session.detach();
    return;
  }

  let closed = false;
  const onClose = () => {
    closed = true;
    session.detach();
  };
  res.on('close', onClose);
  res.on('error', onClose);
  req.on('aborted', onClose);

  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  const write = (text: string): boolean => {
    if (closed || res.writableEnded || res.destroyed) return false;
    try {
      return res.write(text);
    } catch {
      onClose();
      return false;
    }
  };

  const keepAlive = setInterval(() => write(': keep-alive\n\n'), options.keepAliveMs ?? SSE_KEEP_ALIVE_MS);
  keepAlive.unref?.();

  try {
    write(
      formatSseFrame('start', {
        conversationId: session.conversationId,
        messageId: session.messageId,
        userMessageId: session.userMessageId,
      }),
    );
    for await (const event of session.events) {
      if (closed) break;
      const flushed = write(toSseFrame(event));
      if (!flushed && !closed && !res.writableEnded && !res.destroyed) {
        // Slow reader: wait until the socket drains (or the client leaves) before writing more.
        await new Promise<void>((resolve) => {
          const done = () => {
            res.off('drain', done);
            res.off('close', done);
            res.off('error', done);
            resolve();
          };
          res.once('drain', done);
          res.once('close', done);
          res.once('error', done);
        });
      }
    }
  } finally {
    clearInterval(keepAlive);
    res.off('close', onClose);
    res.off('error', onClose);
    req.off('aborted', onClose);
    if (!closed && !res.writableEnded && !res.destroyed) res.end();
  }
}
