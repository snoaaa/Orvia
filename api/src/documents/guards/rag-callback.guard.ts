import {
  BadRequestException,
  CanActivate,
  type ExecutionContext,
  Injectable,
  Logger,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';
import { emitStructuredStageLog, getRequestId, sanitizeRequestId } from '../../common/observability/index.js';
import type { RagConfig } from '../../config/index.js';

function constantTimeTokenMatch(presented: string, expected: string): boolean {
  const presentedDigest = createHash('sha256').update(presented, 'utf8').digest();
  const expectedDigest = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(presentedDigest, expectedDigest);
}

function extractServiceToken(request: Request): string | null {
  const authHeader = request.header('authorization')?.trim();
  if (authHeader) {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader);
    if (!match) return null;
    const bearer = match[1]?.trim();
    return bearer || null;
  }

  const serviceHeader = request.header('x-service-token')?.trim();
  return serviceHeader || null;
}

/**
 * Protects internal RAG -> Backend webhook endpoints (#235, #216).
 * Only accepts `RAG_BACKEND_CALLBACK_TOKEN` (and optional `_PREVIOUS` rotation secret);
 * never accepts end-user JWTs or the outbound `RAG_SERVICE_TOKEN`.
 */
@Injectable()
export class RagCallbackGuard implements CanActivate {
  private readonly logger = new Logger(RagCallbackGuard.name);

  constructor(@Optional() private readonly configService?: ConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request>();
    const requestId = sanitizeRequestId(getRequestId() ?? request.header('x-request-id'));
    const rag = this.configService?.get<RagConfig>('rag');

    const expectedContractVersion = rag?.contractVersion ?? process.env.RAG_CONTRACT_VERSION?.trim() ?? '1.0';
    const presentedVersion = request.header('x-orvia-contract-version')?.trim();
    if (presentedVersion && presentedVersion !== expectedContractVersion) {
      throw new BadRequestException(
        `Unsupported contract version '${presentedVersion}' (expected '${expectedContractVersion}')`,
      );
    }

    const activeTokens = [
      rag?.callbackToken ?? process.env.RAG_BACKEND_CALLBACK_TOKEN?.trim() ?? null,
      rag?.callbackTokenPrevious ?? process.env.RAG_BACKEND_CALLBACK_TOKEN_PREVIOUS?.trim() ?? null,
    ].filter((value): value is string => Boolean(value && value.length > 0));

    const presented = extractServiceToken(request);
    if (activeTokens.length === 0 || !presented) {
      emitStructuredStageLog(this.logger, {
        stage: 'rag_callback_auth',
        durationMs: 0,
        result: 'failed',
        requestId,
        message: 'Rejected unauthenticated internal RAG callback request',
        meta: { reason: activeTokens.length === 0 ? 'callback_token_unconfigured' : 'missing_or_malformed_token' },
      });
      throw new UnauthorizedException('Invalid or missing RAG callback service token');
    }

    const matched = activeTokens.some((candidate) => constantTimeTokenMatch(presented, candidate));
    if (!matched) {
      emitStructuredStageLog(this.logger, {
        stage: 'rag_callback_auth',
        durationMs: 0,
        result: 'failed',
        requestId,
        message: 'Rejected internal RAG callback with invalid service token',
        meta: { reason: 'token_mismatch' },
      });
      throw new UnauthorizedException('Invalid or missing RAG callback service token');
    }

    return true;
  }
}
