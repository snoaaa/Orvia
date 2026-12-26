import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { chatConfig, type ChatConfig } from '../../config/chat.config.js';

export type ChatRateLimitKind = 'question' | 'request';

const WINDOW_MS = 60_000;

/**
 * Requests per user over the last minute (#266). Kept in memory: each API process counts its own requests. The daily
 * quotas and budget, which cost money, are counted in the database (#265).
 */
@Injectable()
export class ChatRateLimiterService {
  private readonly limits: Record<ChatRateLimitKind, number | null>;
  private readonly hits = new Map<string, number[]>();
  private nextSweepAt = 0;

  constructor(@Optional() config?: ConfigService) {
    const chat = config?.get<ChatConfig>('chat') ?? chatConfig().chat;
    this.limits = { question: chat.questionsPerMinute, request: chat.requestsPerMinute };
  }

  /** Counts a request: 0 when it is allowed, otherwise the seconds to wait. A refused request is not counted. */
  hit(userId: string, kind: ChatRateLimitKind, now = Date.now()): number {
    const limit = this.limits[kind];
    if (limit === null) return 0;
    this.sweep(now);

    const key = `${kind}:${userId}`;
    const recent = (this.hits.get(key) ?? []).filter((at) => at > now - WINDOW_MS);
    if (recent.length >= limit) {
      this.hits.set(key, recent);
      return Math.max(1, Math.ceil((recent[0] + WINDOW_MS - now) / 1000));
    }
    recent.push(now);
    this.hits.set(key, recent);
    return 0;
  }

  /** Forgets, once a minute, the users who sent nothing during the last one. */
  private sweep(now: number): void {
    if (now < this.nextSweepAt) return;
    this.nextSweepAt = now + WINDOW_MS;
    for (const [key, times] of this.hits) {
      if (times[times.length - 1] <= now - WINDOW_MS) this.hits.delete(key);
    }
  }
}
