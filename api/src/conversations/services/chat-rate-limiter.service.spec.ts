import type { ConfigService } from '@nestjs/config';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { chatConfig, type ChatConfig } from '../../config/chat.config.js';
import { ChatRateLimiterService } from './chat-rate-limiter.service.js';

const limiter = (chat: ChatConfig) => new ChatRateLimiterService({ get: () => chat } as unknown as ConfigService);

describe('ChatRateLimiterService (#266)', () => {
  it('allows the limit, then gives the seconds until the oldest request leaves the minute', () => {
    const service = limiter({ questionsPerMinute: 2, requestsPerMinute: 5 });
    expect(service.hit('u1', 'question', 0)).toBe(0);
    expect(service.hit('u1', 'question', 10_000)).toBe(0);
    expect(service.hit('u1', 'question', 20_500)).toBe(40);
    expect(service.hit('u1', 'question', 59_999)).toBe(1);
    // The refused ones did not count: one place is free again, and only one.
    expect(service.hit('u1', 'question', 60_000)).toBe(0);
    expect(service.hit('u1', 'question', 60_001)).toBe(10);
  });

  it('counts each user, and questions apart from the other requests', () => {
    const service = limiter({ questionsPerMinute: 1, requestsPerMinute: 1 });
    expect(service.hit('u1', 'question', 0)).toBe(0);
    expect(service.hit('u1', 'request', 0)).toBe(0);
    expect(service.hit('u2', 'question', 0)).toBe(0);
    expect(service.hit('u1', 'question', 1)).toBeGreaterThan(0);
  });

  it('has no limit when it is disabled', () => {
    const service = limiter({ questionsPerMinute: null, requestsPerMinute: null });
    for (let i = 0; i < 1000; i++) expect(service.hit('u1', 'question', i)).toBe(0);
  });

  it('forgets the users who stopped sending', () => {
    const service = limiter({ questionsPerMinute: 1, requestsPerMinute: 1 });
    service.hit('u1', 'question', 0);
    service.hit('u2', 'question', 61_000);
    expect([...(service as unknown as { hits: Map<string, unknown> }).hits.keys()]).toEqual(['question:u2']);
  });
});

describe('chatConfig (#266)', () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ['', 20],
    ['5', 5],
    ['0', null],
    ['unlimited', null],
    ['-3', 20],
    ['many', 20],
  ])('reads CHAT_QUESTIONS_PER_MINUTE=%j as %j', (raw, expected) => {
    vi.stubEnv('CHAT_QUESTIONS_PER_MINUTE', raw);
    expect(chatConfig().chat.questionsPerMinute).toBe(expected);
  });
});
