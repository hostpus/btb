// ============================================================
// circuit-breaker.mjs — Network Failure Circuit Breaker
// Prevents hammering Binance when experiencing repeated errors.
//
// States:
//   CLOSED  → Normal operation, requests pass through
//   OPEN    → Too many failures, all requests blocked for cooldown
//   HALF_OPEN → Cooldown expired, allow one probe request
//
// If the probe succeeds → CLOSED. If it fails → OPEN again.
// ============================================================

import { EventEmitter } from 'events';
import logger from './logger.mjs';

/**
 * @typedef {'CLOSED' | 'OPEN' | 'HALF_OPEN'} CircuitState
 */

export class CircuitBreaker extends EventEmitter {
    /**
     * @param {object} opts
     * @param {number} opts.failureThreshold  - Consecutive failures to trigger OPEN (default 5)
     * @param {number} opts.cooldownMs        - Time to stay OPEN before HALF_OPEN (default 60000)
     * @param {number} opts.successThreshold  - Consecutive successes in HALF_OPEN to close (default 2)
     * @param {string} opts.name              - Name for logging (default 'api')
     */
    constructor(opts = {}) {
        super();
        this.failureThreshold = opts.failureThreshold ?? 5;
        this.cooldownMs = opts.cooldownMs ?? 60000;
        this.successThreshold = opts.successThreshold ?? 2;
        this.name = opts.name ?? 'api';

        /** @type {CircuitState} */
        this.state = 'CLOSED';
        this._failures = 0;
        this._successes = 0;
        this._lastFailureTime = 0;
        this._totalTrips = 0;

        logger.info({
            name: this.name,
            failureThreshold: this.failureThreshold,
            cooldownMs: this.cooldownMs,
        }, '⚡ Circuit breaker initialized');
    }

    /**
     * Check if a request is allowed.
     * @returns {{ allowed: boolean, state: CircuitState, retryAfterMs: number }}
     */
    canExecute() {
        if (this.state === 'CLOSED') {
            return { allowed: true, state: 'CLOSED', retryAfterMs: 0 };
        }

        if (this.state === 'OPEN') {
            const elapsed = Date.now() - this._lastFailureTime;
            if (elapsed >= this.cooldownMs) {
                // Transition to HALF_OPEN
                this.state = 'HALF_OPEN';
                this._successes = 0;
                logger.info({ name: this.name }, '⚡ Circuit → HALF_OPEN (probe allowed)');
                return { allowed: true, state: 'HALF_OPEN', retryAfterMs: 0 };
            }
            return { allowed: false, state: 'OPEN', retryAfterMs: this.cooldownMs - elapsed };
        }

        // HALF_OPEN — allow probe
        return { allowed: true, state: 'HALF_OPEN', retryAfterMs: 0 };
    }

    /**
     * Record a successful request.
     */
    recordSuccess() {
        if (this.state === 'HALF_OPEN') {
            this._successes++;
            if (this._successes >= this.successThreshold) {
                this.state = 'CLOSED';
                this._failures = 0;
                this._successes = 0;
                logger.info({ name: this.name }, '⚡ Circuit → CLOSED (recovered)');
                this.emit('close', { name: this.name });
            }
        } else if (this.state === 'CLOSED') {
            this._failures = 0; // Reset consecutive failures on success
        }
    }

    /**
     * Record a failed request.
     * @param {Error|string} error
     */
    recordFailure(error) {
        this._failures++;
        this._lastFailureTime = Date.now();

        if (this.state === 'HALF_OPEN') {
            // Probe failed — go back to OPEN
            this.state = 'OPEN';
            this._successes = 0;
            logger.warn({ name: this.name, error: error?.message ?? error },
                '⚡ Circuit → OPEN (probe failed)');
            this.emit('open', { name: this.name, failures: this._failures });
            return;
        }

        if (this.state === 'CLOSED' && this._failures >= this.failureThreshold) {
            this.state = 'OPEN';
            this._totalTrips++;
            logger.error({
                name: this.name,
                failures: this._failures,
                cooldownMs: this.cooldownMs,
                totalTrips: this._totalTrips,
            }, '🔴 Circuit → OPEN (threshold reached)');
            this.emit('open', { name: this.name, failures: this._failures, totalTrips: this._totalTrips });
        }
    }

    /**
     * Execute a function through the circuit breaker.
     * @template T
     * @param {() => Promise<T>} fn
     * @returns {Promise<T>}
     */
    async execute(fn) {
        const check = this.canExecute();
        if (!check.allowed) {
            const err = new Error(`Circuit breaker OPEN (${this.name}) — retry in ${Math.ceil(check.retryAfterMs / 1000)}s`);
            err.code = 'CIRCUIT_OPEN';
            err.retryAfterMs = check.retryAfterMs;
            throw err;
        }

        try {
            const result = await fn();
            this.recordSuccess();
            return result;
        } catch (err) {
            this.recordFailure(err);
            throw err;
        }
    }

    /**
     * Force reset to CLOSED (manual intervention).
     */
    reset() {
        this.state = 'CLOSED';
        this._failures = 0;
        this._successes = 0;
        logger.info({ name: this.name }, '⚡ Circuit manually reset to CLOSED');
        this.emit('close', { name: this.name, manual: true });
    }

    /**
     * Get status for monitoring.
     */
    getStatus() {
        return {
            name: this.name,
            state: this.state,
            consecutiveFailures: this._failures,
            totalTrips: this._totalTrips,
            lastFailure: this._lastFailureTime > 0 ? new Date(this._lastFailureTime).toISOString() : null,
        };
    }
}
