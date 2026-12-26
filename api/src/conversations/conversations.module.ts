import { Module } from '@nestjs/common';
import { RagClientModule } from '../rag-client/rag-client.module.js';
import { RagPerformanceModule } from '../rag-performance/rag-performance.module.js';
import { ConversationsController } from './controllers/conversations.controller.js';
import { ChatRateLimitGuard } from './guards/chat-rate-limit.guard.js';
import { ChatRateLimiterService } from './services/chat-rate-limiter.service.js';
import { ConversationMonitoringService } from './services/conversation-monitoring.service.js';
import { ConversationsService } from './services/conversations.service.js';

@Module({
  imports: [RagClientModule, RagPerformanceModule],
  controllers: [ConversationsController],
  providers: [ConversationsService, ConversationMonitoringService, ChatRateLimiterService, ChatRateLimitGuard],
  exports: [ConversationsService, RagClientModule, ChatRateLimiterService, ChatRateLimitGuard],
})
export class ConversationsModule {}
