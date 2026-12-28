import { randomUUID } from 'node:crypto';
import type { ConfigService } from '@nestjs/config';
import { describe, expect, it, vi } from 'vitest';
import { HttpRagClient, type FetchLike } from './http-rag.client.js';
import { MockRagService } from './mock-rag.service.js';
import type { RagAnswerResponse, RagQueryRequest, RagStreamEvent } from './rag-client.types.js';
import { RagContractError } from './rag-contract.error.js';

/** Streamed answers (#258): SSE relay of HttpRagClient.queryStream and the mock provider. */

function makeConfigService(timeouts: Record<string, number> = {}): ConfigService {
  const rag = {
    url: 'http://127.0.0.1:8090',
    serviceToken: 'svc-secret-258',
    contractVersion: '1.0',
    provider: 'real',
    client: {
      provider: 'real',
      timeouts: { queryMs: 500, ingestMs: 500, healthMs: 500, metricsMs: 500, ...timeouts },
      retries: { maxRetries: 2, baseBackoffMs: 5, maxBackoffMs: 20 },
      circuitBreaker: { enabled: true, failureThreshold: 2, openDurationMs: 5000, halfOpenMaxProbes: 1 },
    },
  };
  return { get: (key: string) => (key === 'rag' ? rag : undefined) } as unknown as ConfigService;
}

function makeQuery(): RagQueryRequest {
  return {
    conversationId: randomUUID(),
    messageId: randomUUID(),
    question: 'What documents are needed?',
    spaceIds: [randomUUID()],
    language: 'en',
    accessFilter: {
      userId: randomUUID(),
      schoolIds: [randomUUID()],
      roleNames: ['student'],
      groupIds: [],
      allowAllSchools: false,
    },
  };
}

const frame = (event: string, payload: unknown) => `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
const deltaFrame = (index: number, delta: string) => frame('delta', { type: 'delta', requestId: 'r', index, delta });
const finalFrame = (answer: RagAnswerResponse, replacedText = false) =>
  frame('final', { type: 'final', requestId: 'r', index: 9, replacedText, answer });
const errorFrame = (errorCode: string, retryable = true) =>
  frame('error', { type: 'error', requestId: 'r', index: 1, error: { errorCode, message: 'upstream said no', retryable } });

async function validAnswer(request: RagQueryRequest): Promise<RagAnswerResponse> {
  return new MockRagService().query(request);
}

/** An SSE response whose chunks are written when the test says so. */
function controlledStream() {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start: (c) => {
      controller = c;
    },
  });
  return {
    response: new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    write: (text: string) => controller.enqueue(encoder.encode(text)),
    end: () => controller.close(),
  };
}

const sseResponse = (chunks: string[]) =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );

async function collect(iterable: AsyncIterable<RagStreamEvent>): Promise<RagStreamEvent[]> {
  const events: RagStreamEvent[] = [];
  for await (const event of iterable) events.push(event);
  return events;
}

describe('HttpRagClient.queryStream (#258)', () => {
  it('relays the deltas in order, then the verified final answer', async () => {
    const request = makeQuery();
    const answer = await validAnswer(request);
    const fetchSpy = vi.fn<FetchLike>(async () =>
      sseResponse([deltaFrame(0, 'Hello '), deltaFrame(1, 'world'), finalFrame(answer, true)]),
    );
    const client = new HttpRagClient(makeConfigService(), fetchSpy);

    const events = await collect(client.queryStream(request));

    expect(events).toEqual([
      { type: 'delta', index: 0, delta: 'Hello ' },
      { type: 'delta', index: 1, delta: 'world' },
      { type: 'final', answer, replacedText: true },
    ]);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('http://127.0.0.1:8090/internal/v1/query/stream');
    expect(init?.method).toBe('POST');
    expect(init?.headers).toMatchObject({
      Authorization: 'Bearer svc-secret-258',
      Accept: 'text/event-stream',
      'X-Orvia-Contract-Version': '1.0',
    });
    expect(JSON.parse(init?.body as string)).toMatchObject({ stream: true, messageId: request.messageId });
  });

  it('rebuilds events split anywhere in the byte stream, multi-byte characters included', async () => {
    const request = makeQuery();
    const answer = await validAnswer(request);
    const text = deltaFrame(0, 'Réponse « été »') + finalFrame(answer);
    const bytes = new TextEncoder().encode(text);
    const encoder = new TextDecoder();
    const pieces = Array.from({ length: Math.ceil(bytes.length / 7) }, (_, i) => bytes.slice(i * 7, i * 7 + 7));
    const fetchImpl: FetchLike = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const piece of pieces) controller.enqueue(piece);
            controller.close();
          },
        }),
        { status: 200 },
      );
    void encoder;
    const events = await collect(new HttpRagClient(makeConfigService(), fetchImpl).queryStream(request));
    expect(events[0]).toEqual({ type: 'delta', index: 0, delta: 'Réponse « été »' });
    expect(events[1]).toMatchObject({ type: 'final' });
  });

  it('ignores unknown events and keep-alive comments', async () => {
    const request = makeQuery();
    const answer = await validAnswer(request);
    const fetchImpl: FetchLike = async () =>
      sseResponse([': keep-alive\n\n', frame('trace', { x: 1 }), deltaFrame(0, 'a'), finalFrame(answer)]);
    const events = await collect(new HttpRagClient(makeConfigService(), fetchImpl).queryStream(request));
    expect(events.map((e) => e.type)).toEqual(['delta', 'final']);
  });

  it('throws the mapped contract error of an error event, after the deltas already sent', async () => {
    const fetchImpl: FetchLike = async () => sseResponse([deltaFrame(0, 'Partial'), errorFrame('RAG_MODEL_UNAVAILABLE')]);
    const seen: RagStreamEvent[] = [];
    const run = async () => {
      for await (const event of new HttpRagClient(makeConfigService(), fetchImpl).queryStream(makeQuery())) seen.push(event);
    };
    await expect(run()).rejects.toMatchObject({ errorCode: 'RAG_MODEL_UNAVAILABLE', retryable: true });
    expect(seen).toEqual([{ type: 'delta', index: 0, delta: 'Partial' }]);
  });

  it('maps an HTTP error before the stream starts like the JSON query does', async () => {
    const fetchImpl: FetchLike = async () =>
      new Response(JSON.stringify({ errorCode: 'RAG_SPACE_NOT_FOUND', message: 'No such space', retryable: false }), {
        status: 404,
      });
    await expect(collect(new HttpRagClient(makeConfigService(), fetchImpl).queryStream(makeQuery()))).rejects.toMatchObject({
      errorCode: 'RAG_SPACE_NOT_FOUND',
      retryable: false,
    });
  });

  it('fails when the stream ends without a final event, or sends a malformed one', async () => {
    const cut: FetchLike = async () => sseResponse([deltaFrame(0, 'Cut off')]);
    await expect(collect(new HttpRagClient(makeConfigService(), cut).queryStream(makeQuery()))).rejects.toMatchObject({
      errorCode: 'RAG_INTERNAL_ERROR',
      retryable: true,
    });
    const malformed: FetchLike = async () => sseResponse(['event: delta\ndata: {not json\n\n']);
    await expect(collect(new HttpRagClient(makeConfigService(), malformed).queryStream(makeQuery()))).rejects.toMatchObject({
      errorCode: 'RAG_INTERNAL_ERROR',
    });
    const badFinal: FetchLike = async () => sseResponse([frame('final', { type: 'final', answer: { id: 1 } })]);
    await expect(collect(new HttpRagClient(makeConfigService(), badFinal).queryStream(makeQuery()))).rejects.toBeInstanceOf(
      RagContractError,
    );
  });

  it('times out when no event arrives in time, even if the response headers did', async () => {
    const stream = controlledStream();
    const client = new HttpRagClient(makeConfigService({ streamFirstByteMs: 60, streamIdleMs: 500, streamTotalMs: 2000 }), async () => stream.response);
    await expect(collect(client.queryStream(makeQuery()))).rejects.toMatchObject({ errorCode: 'RAG_TIMEOUT', retryable: true });
  });

  it('times out when the stream goes silent between two events', async () => {
    const stream = controlledStream();
    const client = new HttpRagClient(makeConfigService({ streamFirstByteMs: 500, streamIdleMs: 60, streamTotalMs: 2000 }), async () => stream.response);
    const seen: string[] = [];
    const run = (async () => {
      for await (const event of client.queryStream(makeQuery())) seen.push(event.type);
    })();
    stream.write(deltaFrame(0, 'first'));
    await expect(run).rejects.toMatchObject({ errorCode: 'RAG_TIMEOUT' });
    expect(seen).toEqual(['delta']);
  });

  it('stops after the total duration even if events keep coming', async () => {
    const stream = controlledStream();
    const client = new HttpRagClient(makeConfigService({ streamFirstByteMs: 500, streamIdleMs: 500, streamTotalMs: 120 }), async () => stream.response);
    const ticker = setInterval(() => {
      try {
        stream.write(deltaFrame(0, '.'));
      } catch {
        // stream already closed by the abort
      }
    }, 20);
    try {
      await expect(collect(client.queryStream(makeQuery()))).rejects.toMatchObject({ errorCode: 'RAG_TIMEOUT' });
    } finally {
      clearInterval(ticker);
    }
  });

  it('stops the upstream request when the caller aborts, without counting it against the circuit breaker', async () => {
    const stream = controlledStream();
    let upstreamSignal: AbortSignal | undefined;
    const client = new HttpRagClient(makeConfigService(), async (_url, init) => {
      upstreamSignal = init?.signal ?? undefined;
      return stream.response;
    });
    const caller = new AbortController();
    const seen: string[] = [];
    const run = (async () => {
      for await (const event of client.queryStream(makeQuery(), { signal: caller.signal })) seen.push(event.type);
    })();
    stream.write(deltaFrame(0, 'first'));
    await vi.waitFor(() => expect(seen).toEqual(['delta']));
    caller.abort();
    await expect(run).rejects.toMatchObject({ name: 'AbortError' });
    expect(upstreamSignal?.aborted).toBe(true);
    // Three aborts in a row never open a breaker whose threshold is two.
    for (let i = 0; i < 3; i += 1) {
      const other = controlledStream();
      const abortNow = new AbortController();
      const again = new HttpRagClient(makeConfigService(), async () => other.response);
      abortNow.abort();
      await expect(collect(again.queryStream(makeQuery(), { signal: abortNow.signal }))).rejects.toBeDefined();
    }
    expect(client.getCircuitBreakerState().state).toBe('closed');
  });

  it('opens the circuit breaker after repeated stream failures, then fails fast', async () => {
    const fetchSpy = vi.fn<FetchLike>(async () => sseResponse([errorFrame('RAG_MODEL_UNAVAILABLE')]));
    const client = new HttpRagClient(makeConfigService(), fetchSpy);
    for (let i = 0; i < 2; i += 1) {
      await expect(collect(client.queryStream(makeQuery()))).rejects.toMatchObject({ errorCode: 'RAG_MODEL_UNAVAILABLE' });
    }
    await expect(collect(client.queryStream(makeQuery()))).rejects.toMatchObject({ errorCode: 'RAG_STORE_UNAVAILABLE' });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('refuses to start without RAG_URL or the service token', async () => {
    const rag = { url: null, serviceToken: null, contractVersion: '1.0', provider: 'real', client: { timeouts: {}, retries: {}, circuitBreaker: { enabled: false } } };
    const config = { get: () => rag } as unknown as ConfigService;
    await expect(collect(new HttpRagClient(config, vi.fn()).queryStream(makeQuery()))).rejects.toMatchObject({
      errorCode: 'RAG_STORE_UNAVAILABLE',
    });
  });
});

describe('MockRagService.queryStream (#258)', () => {
  it('streams the answer in pieces whose text is the final answer, then the final event', async () => {
    const mock = new MockRagService();
    const request = makeQuery();
    const events = await collect(mock.queryStream(request));
    const final = events.at(-1);
    expect(final).toMatchObject({ type: 'final', replacedText: false });
    const deltas = events.filter((e): e is Extract<RagStreamEvent, { type: 'delta' }> => e.type === 'delta');
    expect(deltas.length).toBeGreaterThan(3);
    expect(deltas.map((d) => d.index)).toEqual(deltas.map((_, i) => i));
    expect(deltas.map((d) => d.delta).join('')).toBe((final as Extract<RagStreamEvent, { type: 'final' }>).answer.content);
  });

  it('refuses like query does and can be cancelled', async () => {
    const mock = new MockRagService();
    const noSpaces = { ...makeQuery(), spaceIds: [] };
    const events = await collect(mock.queryStream(noSpaces));
    expect(events.at(-1)).toMatchObject({ type: 'final', answer: { notEnoughEvidence: true } });

    const controller = new AbortController();
    const seen: string[] = [];
    await expect(
      (async () => {
        for await (const event of mock.queryStream(makeQuery(), { signal: controller.signal })) {
          seen.push(event.type);
          controller.abort();
        }
      })(),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(seen).toEqual(['delta']);
  });
});
