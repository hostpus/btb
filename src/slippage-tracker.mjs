// ============================================================
// slippage-tracker.mjs — Expected vs actual fill analysis
// Tracks slippage on every order for live performance analysis.
// ============================================================

import logger from './logger.mjs';

/**
 * @typedef {Object} SlippageRecord
 * @property {string}  symbol
 * @property {string}  side
 * @property {number}  expectedPrice  - Price at signal time
 * @property {number}  actualPrice    - Actual fill price
 * @property {number}  slippageBps    - Slippage in basis points
 * @property {number}  slippageDollar - Absolute slippage in quote currency
 * @property {number}  quantity
 * @property {number}  timestamp
 */

export class SlippageTracker {
    constructor() {
        /** @type {SlippageRecord[]} */
        this._records = [];
    }

    /**
     * Record a fill and calculate slippage.
     * @param {object} params
     * @param {string} params.symbol
     * @param {string} params.side          - 'BUY' or 'SELL'
     * @param {number} params.expectedPrice - Price when signal was generated
     * @param {number} params.actualPrice   - Actual fill price from exchange
     * @param {number} params.quantity
     * @returns {SlippageRecord}
     */
    record({ symbol, side, expectedPrice, actualPrice, quantity }) {
        // Positive slippage = unfavorable (paid more for BUY, received less for SELL)
        let slippagePriceDiff;
        if (side === 'BUY') {
            slippagePriceDiff = actualPrice - expectedPrice; // positive = bad
        } else {
            slippagePriceDiff = expectedPrice - actualPrice; // positive = bad
        }

        const slippageBps = (slippagePriceDiff / expectedPrice) * 10000;
        const slippageDollar = slippagePriceDiff * quantity;

        /** @type {SlippageRecord} */
        const record = {
            symbol,
            side,
            expectedPrice,
            actualPrice,
            slippageBps: parseFloat(slippageBps.toFixed(2)),
            slippageDollar: parseFloat(slippageDollar.toFixed(4)),
            quantity,
            timestamp: Date.now(),
        };

        this._records.push(record);

        if (Math.abs(slippageBps) > 10) {
            logger.warn({ ...record }, '⚠️ High slippage detected (>10 bps)');
        } else {
            logger.debug({ ...record }, '📊 Slippage recorded');
        }

        return record;
    }

    /**
     * Get aggregate slippage statistics.
     * @param {string} [symbol] - Optional: filter by symbol
     * @returns {object}
     */
    getStats(symbol) {
        let records = this._records;
        if (symbol) records = records.filter(r => r.symbol === symbol);

        if (records.length === 0) {
            return { count: 0, avgBps: 0, totalDollar: 0, maxBps: 0, minBps: 0 };
        }

        const bpsValues = records.map(r => r.slippageBps);
        const totalDollar = records.reduce((s, r) => s + r.slippageDollar, 0);
        const avgBps = bpsValues.reduce((a, b) => a + b, 0) / bpsValues.length;

        return {
            count: records.length,
            avgBps: parseFloat(avgBps.toFixed(2)),
            totalDollar: parseFloat(totalDollar.toFixed(2)),
            maxBps: parseFloat(Math.max(...bpsValues).toFixed(2)),
            minBps: parseFloat(Math.min(...bpsValues).toFixed(2)),
            medianBps: parseFloat(median(bpsValues).toFixed(2)),
        };
    }

    /**
     * Get recent slippage records.
     * @param {number} [count=20]
     * @returns {SlippageRecord[]}
     */
    getRecent(count = 20) {
        return this._records.slice(-count);
    }

    /**
     * Clear all records (e.g., on day rollover).
     */
    clear() {
        this._records = [];
    }

    /**
     * Serialize for persistence.
     * @returns {SlippageRecord[]}
     */
    serialize() {
        return [...this._records];
    }

    /**
     * Restore from persisted data.
     * @param {SlippageRecord[]} records
     */
    restore(records) {
        this._records = records ?? [];
    }
}

function median(arr) {
    if (arr.length === 0) return 0;
    const sorted = [...arr].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// Export singleton
export const slippageTracker = new SlippageTracker();
