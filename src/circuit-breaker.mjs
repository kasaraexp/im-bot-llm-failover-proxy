export class CircuitBreaker {
  constructor(options = {}) {
    this.name = options.name || 'upstream';
    this.failureThreshold = Math.max(1, Number(options.failureThreshold ?? 2));
    this.cooldownMs = Math.max(100, Number(options.cooldownMs ?? 45000));
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();

    this.state = 'closed';
    this.consecutiveFailures = 0;
    this.totalFailures = 0;
    this.totalSuccesses = 0;
    this.openedUntil = 0;
    this.halfOpenProbeInFlight = false;
    this.lastError = null;
    this.lastFailureAt = null;
    this.lastSuccessAt = null;
  }

  getState() {
    if (this.state === 'open' && this.now() >= this.openedUntil) {
      this.state = 'half_open';
      this.halfOpenProbeInFlight = false;
    }
    return this.state;
  }

  canAttempt() {
    const state = this.getState();
    if (state === 'closed') return true;
    if (state === 'half_open' && !this.halfOpenProbeInFlight) {
      this.halfOpenProbeInFlight = true;
      return true;
    }
    return false;
  }

  recordSuccess() {
    this.state = 'closed';
    this.consecutiveFailures = 0;
    this.totalSuccesses += 1;
    this.openedUntil = 0;
    this.halfOpenProbeInFlight = false;
    this.lastSuccessAt = this.now();
  }

  recordFailure(reason = 'upstream_error') {
    const ts = this.now();
    this.consecutiveFailures += 1;
    this.totalFailures += 1;
    this.lastError = String(reason);
    this.lastFailureAt = ts;
    this.halfOpenProbeInFlight = false;

    if (this.state === 'half_open' || this.consecutiveFailures >= this.failureThreshold) {
      this.state = 'open';
      this.openedUntil = ts + this.cooldownMs;
    }
  }

  cooldownRemainingMs() {
    const state = this.getState();
    if (state !== 'open') return 0;
    return Math.max(0, this.openedUntil - this.now());
  }

  snapshot() {
    const state = this.getState();
    return {
      state,
      consecutiveFailures: this.consecutiveFailures,
      totalFailures: this.totalFailures,
      totalSuccesses: this.totalSuccesses,
      cooldownRemainingMs: this.cooldownRemainingMs(),
      lastError: this.lastError,
      lastFailureAt: this.lastFailureAt,
      lastSuccessAt: this.lastSuccessAt,
    };
  }
}
