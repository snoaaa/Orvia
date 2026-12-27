import { CanActivate, ExecutionContext, HttpException, HttpStatus, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';
import type { AuthenticatedUser } from '../../auth/types/authenticated-user.js';
import { ChatRateLimiterService, type ChatRateLimitKind } from '../services/chat-rate-limiter.service.js';

const CHAT_RATE_LIMIT_KEY = 'chatRateLimit';

/** Counts the route as a question, limited more strictly than the other chat requests (#266). */
export const CountsAsQuestion = () => SetMetadata(CHAT_RATE_LIMIT_KEY, 'question' satisfies ChatRateLimitKind);

/**
 * Limits the chat requests of each user (#266): 429 with a `Retry-After` header above the limit. It runs after the
 * global authentication guard and before the body is validated, so malformed questions count too.
 */
@Injectable()
export class ChatRateLimitGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly limiter: ChatRateLimiterService,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const http = context.switchToHttp();
    const user = http.getRequest<Request & { user?: AuthenticatedUser }>().user;
    if (!user) return true;

    const kind =
      this.reflector.getAllAndOverride<ChatRateLimitKind | undefined>(CHAT_RATE_LIMIT_KEY, [
        context.getHandler(),
        context.getClass(),
      ]) ?? 'request';
    const retryAfter = this.limiter.hit(user.id, kind);
    if (retryAfter === 0) return true;

    http.getResponse<Response>().setHeader('Retry-After', String(retryAfter));
    throw new HttpException(
      {
        statusCode: HttpStatus.TOO_MANY_REQUESTS,
        error: 'Too Many Requests',
        message: `Too many ${kind === 'question' ? 'questions' : 'requests'}. Try again in ${retryAfter} second${retryAfter === 1 ? '' : 's'}.`,
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}
