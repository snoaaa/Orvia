import { Injectable, Logger, type LoggerService } from '@nestjs/common';
import { redactSensitiveText, sanitizeLogFields } from './log-redaction.js';
import { getRequestId } from './request-context.js';

export type LogLevelName = 'log' | 'warn' | 'error' | 'debug' | 'verbose' | 'fatal';

export type StageOutcome = 'ok' | 'failed' | 'error' | 'skipped' | 'rejected';

export interface StructuredStageEvent {
  stage: string;
  durationMs: number;
  result: StageOutcome;
  message: string;
  requestId?: string | null;
  level?: 'log' | 'warn' | 'error';
  meta?: Record<string, unknown>;
}

const STRUCTURED_ENVELOPE = Symbol.for('orvia.structuredEvent');

interface StructuredLogEnvelope {
  [STRUCTURED_ENVELOPE]: true;
  stage: string;
  durationMs: number;
  result: StageOutcome;
  requestId: string | null;
  message: string;
  [key: string]: unknown;
}

function isStructuredEnvelope(value: unknown): value is StructuredLogEnvelope {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<symbol, unknown>)[STRUCTURED_ENVELOPE] === true
  );
}

export function buildStructuredLogRecord(
  level: LogLevelName,
  message: unknown,
  context?: string,
): Record<string, unknown> {
  const base: Record<string, unknown> = {
    timestamp: new Date().toISOString(),
    level: level === 'log' ? 'INFO' : level.toUpperCase(),
    logger: context ?? 'NestApplication',
    requestId: getRequestId(),
  };

  if (isStructuredEnvelope(message)) {
    const safeFields = sanitizeLogFields(message);
    return {
      ...base,
      ...safeFields,
      requestId: message.requestId ?? base.requestId,
      message: redactSensitiveText(message.message),
    };
  }

  if (typeof message === 'object' && message !== null) {
    const sanitized = sanitizeLogFields(message as Record<string, unknown>);
    return {
      ...base,
      message: typeof sanitized.message === 'string' ? sanitized.message : 'Structured event',
      ...sanitized,
    };
  }

  return {
    ...base,
    message: redactSensitiveText(String(message)),
  };
}

@Injectable()
export class StructuredJsonLogger implements LoggerService {
  private readonly jsonOutputEnabled: boolean;

  constructor(jsonOutputEnabled = process.env.LOG_FORMAT !== 'pretty') {
    this.jsonOutputEnabled = jsonOutputEnabled;
  }

  log(message: unknown, ...optionalParams: unknown[]): void {
    this.write('log', message, optionalParams);
  }

  error(message: unknown, ...optionalParams: unknown[]): void {
    this.write('error', message, optionalParams);
  }

  warn(message: unknown, ...optionalParams: unknown[]): void {
    this.write('warn', message, optionalParams);
  }

  debug(message: unknown, ...optionalParams: unknown[]): void {
    this.write('debug', message, optionalParams);
  }

  verbose(message: unknown, ...optionalParams: unknown[]): void {
    this.write('verbose', message, optionalParams);
  }

  fatal(message: unknown, ...optionalParams: unknown[]): void {
    this.write('fatal', message, optionalParams);
  }

  private write(level: LogLevelName, message: unknown, optionalParams: unknown[]): void {
    const lastParam = optionalParams.at(-1);
    const hasContextLabel = typeof lastParam === 'string' && !lastParam.includes('\n');
    const context = hasContextLabel ? lastParam : undefined;
    const record = buildStructuredLogRecord(level, message, context);

    if (level === 'error' || level === 'fatal') {
      const trace = optionalParams.find((item) => typeof item === 'string' && item !== context);
      if (typeof trace === 'string' && trace.length > 0) {
        record.exception = redactSensitiveText(trace);
      }
    }

    const levelLabel = typeof record.level === 'string' ? record.level : level.toUpperCase();
    const loggerLabel = typeof record.logger === 'string' ? record.logger : 'NestApplication';
    const requestLabel = typeof record.requestId === 'string' ? record.requestId : '-';
    const messageLabel = typeof record.message === 'string' ? record.message : '';
    const line = this.jsonOutputEnabled
      ? JSON.stringify(record)
      : `[${levelLabel}] [${loggerLabel}] [req=${requestLabel}] ${messageLabel}`;

    if (level === 'error' || level === 'fatal') {
      process.stderr.write(`${line}\n`);
    } else {
      process.stdout.write(`${line}\n`);
    }
  }
}

export function emitStructuredStageLog(logger: Logger, event: StructuredStageEvent): void {
  const safeMeta = event.meta ? sanitizeLogFields(event.meta) : {};
  const envelope: StructuredLogEnvelope = {
    [STRUCTURED_ENVELOPE]: true,
    ...safeMeta,
    stage: event.stage,
    durationMs: Number(event.durationMs.toFixed(2)),
    result: event.result,
    requestId: event.requestId ?? getRequestId(),
    message: redactSensitiveText(event.message),
  };
  const level = event.level ?? 'log';
  if (level === 'error') {
    logger.error(envelope);
  } else if (level === 'warn') {
    logger.warn(envelope);
  } else {
    logger.log(envelope);
  }
}
