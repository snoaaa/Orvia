import { Module } from '@nestjs/common';
import { ConversationsModule } from '../conversations/conversations.module.js';
import { MobileSyncController } from './controllers/mobile-sync.controller.js';
import { MobileSyncService } from './services/mobile-sync.service.js';
import { SyncFeedService } from './services/sync-feed.service.js';

@Module({
  // For the chat rate limit, which also covers the questions queued offline (#266).
  imports: [ConversationsModule],
  controllers: [MobileSyncController],
  providers: [MobileSyncService, SyncFeedService],
  exports: [MobileSyncService],
})
export class MobileSyncModule {}
