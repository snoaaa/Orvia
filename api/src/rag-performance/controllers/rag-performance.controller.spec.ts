import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthenticatedUser } from '../../auth/types/authenticated-user.js';
import type { RagBudgetGuardService } from '../services/rag-budget-guard.service.js';
import type { RagPerformanceService } from '../services/rag-performance.service.js';
import type { RagSummaryService } from '../services/rag-summary.service.js';
import { RagPerformanceController } from './rag-performance.controller.js';

describe('RagPerformanceController (#89, #264, #265)', () => {
  let controller: RagPerformanceController;
  let mockRagService: {
    findAllMetrics: ReturnType<typeof vi.fn>;
    recordMetric: ReturnType<typeof vi.fn>;
  };
  let mockSummaryService: {
    getSummary: ReturnType<typeof vi.fn>;
  };
  let mockBudgetGuardService: {
    getConsumption: ReturnType<typeof vi.fn>;
  };

  const mockActor: AuthenticatedUser = {
    id: 'user-admin',
    sessionId: 'session-1',
    email: 'admin@school-a.edu',
    fullName: 'School Admin',
    status: 'ACTIVE',
    isPlatformAdmin: false,
    permissions: ['metrics:view'],
    schoolIds: ['school-a'],
    assignments: [
      {
        role: 'SCHOOL_ADMIN',
        scope: 'school',
        schoolId: 'school-a',
        schoolStatus: 'active',
        groupId: null,
        permissions: ['metrics:view'],
      },
    ],
  };

  beforeEach(() => {
    mockRagService = {
      findAllMetrics: vi.fn(),
      recordMetric: vi.fn(),
    };
    mockSummaryService = {
      getSummary: vi.fn(),
    };
    mockBudgetGuardService = {
      getConsumption: vi.fn(),
    };
    controller = new RagPerformanceController(
      mockRagService as unknown as RagPerformanceService,
      mockSummaryService as unknown as RagSummaryService,
      mockBudgetGuardService as unknown as RagBudgetGuardService,
    );
  });

  it('delegates getMetrics to ragService.findAllMetrics with query and actor', async () => {
    const query = { schoolId: 'school-a' };
    mockRagService.findAllMetrics.mockResolvedValueOnce([{ id: 'metric-1', status: 'success' }]);

    const result = await controller.getMetrics(query, mockActor);
    expect(mockRagService.findAllMetrics).toHaveBeenCalledWith(query, mockActor);
    expect(result).toHaveLength(1);
  });

  it('delegates getSummary to summaryService.getSummary with actor and query', async () => {
    const query = { range: '30d' as const, schoolId: 'school-a' };
    mockSummaryService.getSummary.mockResolvedValueOnce({ range: '30d', totals: { requests: 5 } });

    const result = await controller.getSummary(query, mockActor);
    expect(mockSummaryService.getSummary).toHaveBeenCalledWith(mockActor, query);
    expect(result.totals.requests).toBe(5);
  });

  it('delegates getConsumption to budgetGuardService.getConsumption with actor and query (#265)', async () => {
    const query = { schoolId: 'school-a', topUsersLimit: 10 };
    mockBudgetGuardService.getConsumption.mockResolvedValueOnce({ scope: 'school', schools: [], topUsers: [] });

    const result = await controller.getConsumption(query, mockActor);
    expect(mockBudgetGuardService.getConsumption).toHaveBeenCalledWith(mockActor, query);
    expect(result.scope).toBe('school');
  });

  it('delegates createMetric to ragService.recordMetric', async () => {
    const dto = {
      messageId: 'msg-1',
      modelUsed: 'deepseek-chat',
      latencyTotalMs: 1000,
      tokensIn: 100,
      tokensOut: 50,
      cost: 0.001,
      chunksRetrieved: 5,
      chunksUsed: 2,
      citationsValid: 2,
      citationsInvalid: 0,
      insufficientEvidence: false,
      status: 'success',
    };
    mockRagService.recordMetric.mockResolvedValueOnce({ id: 'metric-1', ...dto });

    const result = await controller.createMetric(dto);
    expect(mockRagService.recordMetric).toHaveBeenCalledWith(dto);
    expect(result.id).toBe('metric-1');
  });
});
