import { BadRequestException, type ExecutionContext, UnauthorizedException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { afterEach, describe, expect, it } from 'vitest';
import { ragConfig } from '../../config/rag.config.js';
import { RagCallbackGuard } from './rag-callback.guard.js';

function mockExecutionContext(headers: Record<string, string | undefined>): ExecutionContext {
  const lowered = new Map(
    Object.entries(headers)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => [k.toLowerCase(), v as string]),
  );
  const req = {
    header: (name: string) => lowered.get(name.toLowerCase()),
  };
  return {
    switchToHttp: () => ({
      getRequest: () => req,
    }),
  } as unknown as ExecutionContext;
}

function mockConfigService(values: {
  callbackToken?: string | null;
  callbackTokenPrevious?: string | null;
  contractVersion?: string;
}): ConfigService {
  return {
    get: (key: string) =>
      key === 'rag'
        ? {
            url: 'http://127.0.0.1:8090',
            serviceToken: 'outbound-service-token-xyz',
            callbackToken: values.callbackToken ?? null,
            callbackTokenPrevious: values.callbackTokenPrevious ?? null,
            contractVersion: values.contractVersion ?? '1.0',
          }
        : undefined,
  } as unknown as ConfigService;
}

describe('RagCallbackGuard (#235)', () => {
  const envBackup = {
    RAG_SERVICE_TOKEN: process.env.RAG_SERVICE_TOKEN,
    RAG_BACKEND_CALLBACK_TOKEN: process.env.RAG_BACKEND_CALLBACK_TOKEN,
    RAG_BACKEND_CALLBACK_TOKEN_PREVIOUS: process.env.RAG_BACKEND_CALLBACK_TOKEN_PREVIOUS,
  };

  afterEach(() => {
    process.env.RAG_SERVICE_TOKEN = envBackup.RAG_SERVICE_TOKEN;
    process.env.RAG_BACKEND_CALLBACK_TOKEN = envBackup.RAG_BACKEND_CALLBACK_TOKEN;
    process.env.RAG_BACKEND_CALLBACK_TOKEN_PREVIOUS = envBackup.RAG_BACKEND_CALLBACK_TOKEN_PREVIOUS;
  });

  it('allows active and previous callback tokens cleanly', () => {
    const guard = new RagCallbackGuard(
      mockConfigService({
        callbackToken: 'cb-active-123',
        callbackTokenPrevious: 'cb-prev-456',
      }),
    );

    expect(guard.canActivate(mockExecutionContext({ authorization: 'Bearer cb-active-123' }))).toBe(true);
    expect(guard.canActivate(mockExecutionContext({ authorization: 'Bearer cb-prev-456' }))).toBe(true);
    expect(guard.canActivate(mockExecutionContext({ 'x-service-token': 'cb-active-123' }))).toBe(true);
  });

  it('rejects missing tokens, wrong tokens, user JWTs, and outbound RAG_SERVICE_TOKEN with 401', () => {
    const guard = new RagCallbackGuard(
      mockConfigService({ callbackToken: 'cb-secret-only' }),
    );

    expect(() => guard.canActivate(mockExecutionContext({}))).toThrow(UnauthorizedException);
    expect(() =>
      guard.canActivate(mockExecutionContext({ authorization: 'Bearer wrong-token' })),
    ).toThrow(UnauthorizedException);
    expect(() =>
      guard.canActivate(mockExecutionContext({ authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.user.jwt' })),
    ).toThrow(UnauthorizedException);
    expect(() =>
      guard.canActivate(mockExecutionContext({ authorization: 'Bearer outbound-service-token-xyz' })),
    ).toThrow(UnauthorizedException);
  });

  it('fails closed when callback token is not configured and rejects mismatched contract versions', () => {
    delete process.env.RAG_BACKEND_CALLBACK_TOKEN;
    delete process.env.RAG_BACKEND_CALLBACK_TOKEN_PREVIOUS;
    const unconfigured = new RagCallbackGuard(mockConfigService({ callbackToken: null }));
    expect(() =>
      unconfigured.canActivate(mockExecutionContext({ authorization: 'Bearer anything' })),
    ).toThrow(UnauthorizedException);

    const guard = new RagCallbackGuard(mockConfigService({ callbackToken: 'cb-secret-only' }));
    expect(() =>
      guard.canActivate(
        mockExecutionContext({
          authorization: 'Bearer cb-secret-only',
          'x-orvia-contract-version': '2.0',
        }),
      ),
    ).toThrow(BadRequestException);
  });

  it('ragConfig rejects identical RAG_SERVICE_TOKEN and RAG_BACKEND_CALLBACK_TOKEN', () => {
    process.env.RAG_SERVICE_TOKEN = 'shared-dangerous-token';
    process.env.RAG_BACKEND_CALLBACK_TOKEN = 'shared-dangerous-token';
    expect(() => ragConfig()).toThrow('RAG_BACKEND_CALLBACK_TOKEN must differ from RAG_SERVICE_TOKEN');
  });
});
