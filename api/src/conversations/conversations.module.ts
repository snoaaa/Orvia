import { Module } from '@nestjs/common';
import { RagClientModule } from '../rag-client/rag-client.module.js';
import { RagPerformanceModule } from '../rag-performance/rag-performance.module.js';
import { ConversationsController } from './controllers/conversations.controller.js';
import { ConversationsService } from './services/conversations.service.js';

@Module({
  imports: [RagClientModule, RagPerformanceModule],
  controllers: [ConversationsController],
  providers: [ConversationsService],
  exports: [ConversationsService, RagClientModule],
})
export class ConversationsModule {}
