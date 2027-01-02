import { Injectable, Logger, type NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { resolveRequestLocale } from '../i18n/request-locale.util.js';
import { REQUEST_ID_HEADER, runWithRequestContext, sanitizeRequestId } from './request-context.js';
import { emitStructuredStageLog } from './structured-logger.service.js';

export type RequestWithCorrelationId = Request & { requestId?: string };

@Injectable()
export class RequestIdMiddleware implements NestMiddleware {
  private readonly logger = new Logger(RequestIdMiddleware.name);

  use(req: RequestWithCorrelationId, res: Response, next: NextFunction): void {
    const requestId = sanitizeRequestId(req.header(REQUEST_ID_HEADER));
    req.requestId = requestId;
    res.setHeader(REQUEST_ID_HEADER, requestId);

    const startedAt = performance.now();
    let logged = false;
    const emitHttpCompletion = (aborted: boolean) => {
      if (logged) return;
      logged = true;
      const durationMs = performance.now() - startedAt;
      const cleanPath = (req.originalUrl || req.url || '').split('?')[0];
      emitStructuredStageLog(this.logger, {
        stage: 'http_request',
        durationMs,
        result: aborted ? 'error' : res.statusCode < 400 ? 'ok' : 'failed',
        requestId,
        level: aborted || res.statusCode >= 500 ? 'error' : 'log',
        message: aborted ? 'Request connection closed before response finished' : 'Request completed',
        meta: {
          method: req.method,
          path: cleanPath,
          statusCode: res.statusCode,
        },
      });
    };

    res.on('finish', () => emitHttpCompletion(false));
    res.on('close', () => {
      if (!res.writableFinished) {
        emitHttpCompletion(true);
      }
    });

    runWithRequestContext(
      requestId,
      () => {
        next();
      },
      resolveRequestLocale(req.header('accept-language')),
    );
  }
}
