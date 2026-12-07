import { RagContractError } from './rag-contract.error.js';

export type CircuitBreakerState = 'closed' | 'open' | 'half_open';

export interface RagCircuitBreakerOptions {
  enabled: boolean;
  failureThreshold: number;
  openDurationMs: number;
  halfOpenMaxProbes: number;
  clock?: () => number;
}

export interface CircuitBreakerSnapshot {
  state: CircuitBreakerState;
  consecutiveFailures: number;
  openedUntilMs: number | null;
  halfOpenInFlight: number;
}

/**
 * Fail-fast circuit breaker protecting chat and indexing callers from sustained RAG outages (#217).
 */
export class RagCircuitBreaker {
  private state: CircuitBreakerState = 'closed';
  private consecutiveFailures = 0;
  private openedUntilMs: number | null = null;
  private halfOpenInFlight = 0;
  private readonly clock: () => number;

  constructor(private readonly options: RagCircuitBreakerOptions) {
    this.clock = options.clock ?? (() => Date.now());
  }

  getSnapshot(): CircuitBreakerSnapshot {
    return {
      state: this.currentState(),
      consecutiveFailures: this.consecutiveFailures,
      openedUntilMs: this.openedUntilMs,
      halfOpenInFlight: this.halfOpenInFlight,
    };
  }

  reset(): void {
    this.state = 'closed';
    this.consecutiveFailures = 0;
    this.openedUntilMs = null;
    this.halfOpenInFlight = 0;
  }

  private currentState(): CircuitBreakerState {
    if (!this.options.enabled) {
      return 'closed';
    }
    if (this.state === 'open' && this.openedUntilMs !== null && this.clock() >= this.openedUntilMs) {
      this.state = 'half_open';
      this.halfOpenInFlight = 0;
    }
    return this.state;
  }

  acquirePermit(requestId: string): boolean {
    if (!this.options.enabled) {
      return false;
    }
    const nowState = this.currentState();
    if (nowState === 'open') {
      throw new RagContractError({
        errorCode: 'RAG_STORE_UNAVAILABLE',
        message: 'RAG service circuit breaker is open; please retry shortly.',
        requestId,
        retryable: true,
      });
    }
    if (nowState === 'half_open') {
      if (this.halfOpenInFlight >= this.options.halfOpenMaxProbes) {
        throw new RagContractError({
          errorCode: 'RAG_STORE_UNAVAILABLE',
          message: 'RAG service recovery probe already in progress; please retry shortly.',
          requestId,
          retryable: true,
        });
      }
      this.halfOpenInFlight += 1;
      return true;
    }
    return false;
  }

  recordSuccess(wasHalfOpenProbe: boolean): void {
    if (!this.options.enabled) {
      return;
    }
    if (wasHalfOpenProbe && this.halfOpenInFlight > 0) {
      this.halfOpenInFlight -= 1;
    }
    this.state = 'closed';
    this.consecutiveFailures = 0;
    this.openedUntilMs = null;
  }

  recordFailure(wasHalfOpenProbe: boolean, countsTowardOpen: boolean): void {
    if (!this.options.enabled) {
      return;
    }
    if (wasHalfOpenProbe && this.halfOpenInFlight > 0) {
      this.halfOpenInFlight -= 1;
    }
    if (!countsTowardOpen) {
      return;
    }

    if (this.state === 'half_open' || wasHalfOpenProbe) {
      this.tripOpen();
      return;
    }

    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= this.options.failureThreshold) {
      this.tripOpen();
    }
  }

  private tripOpen(): void {
    this.state = 'open';
    this.halfOpenInFlight = 0;
    this.openedUntilMs = this.clock() + this.options.openDurationMs;
  }
}
