// ============================================================
// rate-limiter.mjs — Proactive token-bucket rate limiter
// Binance allows 1200 weight/min for REST and 10 orders/sec.
// This module proactively delays requests to stay under limits.
// ============================================================

import logger from './logger.mjs';

/**
 * Token-bucket rate limiter for Binance REST API.
 */
export class RateLimiter {
    /**
     * @param {object} opts
     * @param {number} opts.maxWeight       - Max weight per minute (default 1200)
     * @param {number} opts.maxOrders       - Max orders per second (default 10)
     * @param {number} opts.safetyMarginPct - Keep usage below this % of limit (default 80)
     */
    constructor(opts = {}) {
        this.maxWeight = opts.maxWeight ?? 1200;
        this.maxOrders = opts.maxOrders ?? 10;
        this.safetyMargin = (opts.safetyMarginPct ?? 80) / 100;

        /** @type {{ weight: number, time: number }[]} */
        this._weightLog = [];
        /** @type {number[]} epoch ms of recent orders */
        this._orderLog = [];

        this._effectiveWeightLimit = Math.floor(this.maxWeight * this.safetyMargin);
        this._effectiveOrderLimit = Math.floor(this.maxOrders * this.safetyMargin);

        logger.info({
            maxWeight: this.maxWeight, maxOrders: this.maxOrders,
            effectiveWeight: this._effectiveWeightLimit,
        }, 'Rate limiter initialized');
    }

    /**
     * Record a request's weight (from X-MBX-USED-WEIGHT-1M header).
     * @param {number} weight
     */
    recordWeight(weight) {
        const now = Date.now();
        this._weightLog.push({ weight, time: now });
        this._pruneWeightLog(now);
    }

    /**
     * Record an order placement.
     */
    recordOrder() {
        const now = Date.now();
        this._orderLog.push(now);
        this._pruneOrderLog(now);
    }

    /**
     * Get the current weight used in the last minute.
     * @returns {number}
     */
    getCurrentWeight() {
        this._pruneWeightLog(Date.now());
        if (this._weightLog.length === 0) return 0;
        // Use the latest reported weight as the source of truth
        return this._weightLog[this._weightLog.length - 1].weight;
    }

    /**
     * Get the number of orders in the last second.
     * @returns {number}
     */
    getCurrentOrderRate() {
        this._pruneOrderLog(Date.now());
        return this._orderLog.length;
    }

    /**
     * Calculate delay in ms needed before the next request.
     * Returns 0 if no delay is needed.
     * @param {number} [requestWeight=1] - Expected weight of the next request
     * @returns {number} ms to wait
     */
    getDelay(requestWeight = 1) {
        const now = Date.now();

        // Check weight budget
        const currentWeight = this.getCurrentWeight();
        if (currentWeight + requestWeight > this._effectiveWeightLimit) {
            // Need to wait until oldest weight entry expires (>1 min old)
            const oldestEntry = this._weightLog[0];
            if (oldestEntry) {
                const waitMs = Math.max(0, 60000 - (now - oldestEntry.time)) + 100;
                logger.warn({
                    currentWeight, limit: this._effectiveWeightLimit,
                    waitMs, requestWeight,
                }, '⏳ Rate limiter: delaying request (weight budget)');
                return waitMs;
            }
        }

        // Check order rate
        const orderRate = this.getCurrentOrderRate();
        if (orderRate >= this._effectiveOrderLimit) {
            const oldestOrder = this._orderLog[0];
            if (oldestOrder) {
                const waitMs = Math.max(0, 1000 - (now - oldestOrder)) + 50;
                logger.warn({
                    orderRate, limit: this._effectiveOrderLimit, waitMs,
                }, '⏳ Rate limiter: delaying order (rate limit)');
                return waitMs;
            }
        }

        return 0;
    }

    /**
     * Wait for rate-limit budget to be available, then proceed.
     * Call this before every API request.
     * @param {number} [requestWeight=1]
     */
    async acquire(requestWeight = 1) {
        const delay = this.getDelay(requestWeight);
        if (delay > 0) {
            await new Promise(r => setTimeout(r, delay));
        }
    }

    /**
     * Update from Binance response headers.
     * @param {Headers} headers - fetch Response headers
     */
    updateFromHeaders(headers) {
        const weight = headers.get('X-MBX-USED-WEIGHT-1M');
        if (weight) {
            this.recordWeight(parseInt(weight, 10));
        }
        const orderCount = headers.get('X-MBX-ORDER-COUNT-1S');
        if (orderCount) {
            // Sync our order log with Binance's view
        }
    }

    /**
     * Get current status for monitoring.
     * @returns {{ weightUsed: number, weightLimit: number, orderRate: number, orderLimit: number, throttled: boolean }}
     */
    getStatus() {
        const weightUsed = this.getCurrentWeight();
        const orderRate = this.getCurrentOrderRate();
        return {
            weightUsed,
            weightLimit: this._effectiveWeightLimit,
            orderRate,
            orderLimit: this._effectiveOrderLimit,
            throttled: weightUsed > this._effectiveWeightLimit * 0.9 || orderRate >= this._effectiveOrderLimit,
            weightPct: ((weightUsed / this.maxWeight) * 100).toFixed(1) + '%',
        };
    }

    _pruneWeightLog(now) {
        // Keep only entries from the last 60 seconds
        const cutoff = now - 60000;
        while (this._weightLog.length > 0 && this._weightLog[0].time < cutoff) {
            this._weightLog.shift();
        }
    }

    _pruneOrderLog(now) {
        // Keep only entries from the last 1 second
        const cutoff = now - 1000;
        while (this._orderLog.length > 0 && this._orderLog[0] < cutoff) {
            this._orderLog.shift();
        }
    }
}

// Export singleton
export const rateLimiter = new RateLimiter();
