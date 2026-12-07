import { describe, expect, it } from 'vitest';
import { RagCircuitBreaker } from './circuit-breaker.js';
import { RagContractError } from './rag-contract.error.js';

describe('RagCircuitBreaker (#217)', () => {
  it('opens after consecutive availability failures, rejects fast while open, and recovers via half-open probe', () => {
    let nowMs = 1000;
    const breaker = new RagCircuitBreaker({
      enabled: true,
      failureThreshold: 3,
      openDurationMs: 5000,
      halfOpenMaxProbes: 1,
      clock: () => nowMs,
    });

    expect(breaker.getSnapshot().state).toBe('closed');

    // Semantic client errors (countsTowardOpen=false) must NOT open the breaker.
    for (let i = 0; i < 5; i += 1) {
      const halfOpen = breaker.acquirePermit('req-4xx');
      expect(halfOpen).toBe(false);
      breaker.recordFailure(halfOpen, false);
    }
    expect(breaker.getSnapshot().state).toBe('closed');

    // Availability failures increment consecutiveFailures until threshold=3 trips open.
    for (let i = 0; i < 3; i += 1) {
      const halfOpen = breaker.acquirePermit(`req-fail-${i}`);
      breaker.recordFailure(halfOpen, true);
    }
    expect(breaker.getSnapshot().state).toBe('open');

    // While open (< 5000ms elapsed), calls fail fast without touching upstream.
    expect(() => breaker.acquirePermit('req-open')).toThrow(RagContractError);

    // Past cooldown, breaker moves to half_open and admits a single probe.
    nowMs += 5001;
    expect(breaker.getSnapshot().state).toBe('half_open');
    const probe1 = breaker.acquirePermit('req-probe-1');
    expect(probe1).toBe(true);
    expect(() => breaker.acquirePermit('req-concurrent')).toThrow(RagContractError);

    // Failed probe trips straight back open.
    breaker.recordFailure(probe1, true);
    expect(breaker.getSnapshot().state).toBe('open');

    // After second cooldown, successful probe closes the breaker cleanly.
    nowMs += 5001;
    const probe2 = breaker.acquirePermit('req-probe-2');
    expect(probe2).toBe(true);
    breaker.recordSuccess(probe2);
    expect(breaker.getSnapshot()).toMatchObject({ state: 'closed', consecutiveFailures: 0 });
  });
});
