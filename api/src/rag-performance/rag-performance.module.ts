import { Module } from '@nestjs/common';
import { RagPerformanceController } from './controllers/rag-performance.controller.js';
import { RagPerformanceService } from './services/rag-performance.service.js';
import { RagSummaryService } from './services/rag-summary.service.js';

@Module({
  controllers: [RagPerformanceController],
  providers: [RagPerformanceService, RagSummaryService],
  exports: [RagPerformanceService, RagSummaryService],
})
export class RagPerformanceModule {}
