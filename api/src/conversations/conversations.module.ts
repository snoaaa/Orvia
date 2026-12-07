import { Module } from '@nestjs/common';
import { RagClientModule } from '../rag-client/rag-client.module.js';
import { ConversationsController } from './controllers/conversations.controller.js';
import { ConversationsService } from './services/conversations.service.js';

@Module({
  imports: [RagClientModule],
  controllers: [ConversationsController],
  providers: [ConversationsService],
  exports: [ConversationsService, RagClientModule],
})
export class ConversationsModule {}
