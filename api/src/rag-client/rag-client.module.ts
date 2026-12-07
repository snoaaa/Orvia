import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { RagConfig } from '../config/rag.config.js';
import { HttpRagClient } from './http-rag.client.js';
import { MockRagService } from './mock-rag.service.js';
import { RagAccessFilterService } from './rag-access-filter.service.js';
import { RAG_SERVICE, type RagService } from './rag-service.interface.js';

export function selectRagService(
  configService: ConfigService | undefined,
  mockRagService: MockRagService,
  httpRagClient: HttpRagClient,
): RagService {
  const configured =
    configService?.get<RagConfig>('rag')?.provider ??
    (process.env.RAG_PROVIDER?.trim().toLowerCase() === 'real' ? 'real' : 'mock');
  return configured === 'real' ? httpRagClient : mockRagService;
}

/**
 * Config-driven RAG client module (#120, #217).
 * Selects `HttpRagClient` when `RAG_PROVIDER=real` or `MockRagService` otherwise.
 */
@Module({
  providers: [
    MockRagService,
    HttpRagClient,
    RagAccessFilterService,
    {
      provide: RAG_SERVICE,
      inject: [{ token: ConfigService, optional: true }, MockRagService, HttpRagClient],
      useFactory: (
        configService: ConfigService | undefined,
        mockRag: MockRagService,
        httpRag: HttpRagClient,
      ): RagService => selectRagService(configService, mockRag, httpRag),
    },
  ],
  exports: [RAG_SERVICE, MockRagService, HttpRagClient, RagAccessFilterService],
})
export class RagClientModule {}
