import { Module } from '@nestjs/common';
import { ConversationsModule } from '../conversations/conversations.module.js';
import { SearchController } from './controllers/search.controller.js';
import { SearchService } from './services/search.service.js';

@Module({
  // For the RAG client and the per-user rate limit (#266).
  imports: [ConversationsModule],
  controllers: [SearchController],
  providers: [SearchService],
  // AR evidence lookup reuses the corpus search (same access rules and RAG search, #291+ AR).
  exports: [SearchService],
})
export class SearchModule {}
