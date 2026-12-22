import { Module } from '@nestjs/common';
import { RagPerformanceController } from './controllers/rag-performance.controller.js';
import { RagBudgetGuardService } from './services/rag-budget-guard.service.js';
import { RagPerformanceService } from './services/rag-performance.service.js';
import { RagSummaryService } from './services/rag-summary.service.js';

@Module({
  controllers: [RagPerformanceController],
  providers: [RagPerformanceService, RagSummaryService, RagBudgetGuardService],
  exports: [RagPerformanceService, RagSummaryService, RagBudgetGuardService],
})
export class RagPerformanceModule {}
