// ============================================================
// trailing-stop.mjs — ATR-based trailing stop-loss engine
// Ratchets stop-loss upward (long) or downward (short) as the
// trade moves in your favor. Never moves against you.
// ============================================================

import logger from './logger.mjs';

/**
 * Calculate Average True Range (ATR) from candle data.
 * @param {Array<{high: number, low: number, close: number}>} candles
 * @param {number} period - ATR period (default 14)
 * @returns {number} ATR value
 */
export function calcATR(candles, period = 14) {
    if (candles.length < 2) return 0;

    const trs = [];
    for (let i = 1; i < candles.length; i++) {
        const high = candles[i].high;
        const low = candles[i].low;
        const prevClose = candles[i - 1].close;
        const tr = Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose));
        trs.push(tr);
    }

    if (trs.length < period) {
        // Not enough data — use simple average of what we have
        return trs.reduce((a, b) => a + b, 0) / trs.length;
    }

    // Use Wilder's smoothed ATR
    let atr = trs.slice(0, period).reduce((a, b) => a + b, 0) / period;
    for (let i = period; i < trs.length; i++) {
        atr = (atr * (period - 1) + trs[i]) / period;
    }

    return atr;
}

/**
 * Manages trailing stops for active positions.
 */
export class TrailingStopManager {
    /**
     * @param {object} opts
     * @param {number} opts.atrMultiplier - ATR multiplier for stop distance (e.g. 2.0 = 2×ATR)
     * @param {number} opts.atrPeriod     - ATR calculation period (default 14)
     */
    constructor(opts) {
        this.atrMultiplier = opts.atrMultiplier ?? 2.0;
        this.atrPeriod = opts.atrPeriod ?? 14;

        /** @type {Map<string, TrailingStopState>} */
        this._stops = new Map();
    }

    /**
     * @typedef {Object} TrailingStopState
     * @property {string}  symbol
     * @property {string}  side       - 'LONG' or 'SHORT'
     * @property {number}  entryPrice
     * @property {number}  currentStop
     * @property {number}  highWaterMark  - highest price since entry (long) / lowest (short)
     * @property {number}  lastATR
     */

    /**
     * Initialize a trailing stop for a new position.
     * @param {string} symbol
     * @param {string} side       - 'LONG' or 'SHORT'
     * @param {number} entryPrice
     * @param {number} initialStop - Initial stop-loss from risk firewall
     * @param {number} atr         - Current ATR value
     */
    initStop(symbol, side, entryPrice, initialStop, atr) {
        const state = {
            symbol,
            side,
            entryPrice,
            currentStop: initialStop,
            highWaterMark: entryPrice,
            lastATR: atr,
        };

        this._stops.set(symbol, state);
        logger.info({
            symbol, side, entryPrice, initialStop,
            atr: atr.toFixed(2), atrDistance: (atr * this.atrMultiplier).toFixed(2),
        }, '📏 Trailing stop initialized');
    }

    /**
     * Update the trailing stop with the latest price.
     * Call this on every new candle or price tick.
     * @param {string} symbol
     * @param {number} currentPrice
     * @param {number} [atr] - Updated ATR (optional; uses last if not provided)
     * @returns {{ triggered: boolean, newStop: number, highWaterMark: number } | null}
     */
    update(symbol, currentPrice, atr) {
        const state = this._stops.get(symbol);
        if (!state) return null;

        if (atr !== undefined) state.lastATR = atr;
        const atrDistance = state.lastATR * this.atrMultiplier;

        if (state.side === 'LONG') {
            // Update high-water mark
            if (currentPrice > state.highWaterMark) {
                state.highWaterMark = currentPrice;
            }

            // Ratchet stop up: new stop = highWaterMark - ATR × multiplier
            const candidateStop = state.highWaterMark - atrDistance;
            if (candidateStop > state.currentStop) {
                const oldStop = state.currentStop;
                state.currentStop = candidateStop;
                logger.debug({
                    symbol, oldStop: oldStop.toFixed(2), newStop: candidateStop.toFixed(2),
                    hwm: state.highWaterMark.toFixed(2),
                }, '📈 Trailing stop ratcheted up');
            }

            // Check if stop is triggered
            if (currentPrice <= state.currentStop) {
                logger.info({
                    symbol, currentPrice, stopPrice: state.currentStop,
                    pnlPct: ((state.currentStop - state.entryPrice) / state.entryPrice * 100).toFixed(2),
                }, '🔔 Trailing stop triggered (LONG)');
                return { triggered: true, newStop: state.currentStop, highWaterMark: state.highWaterMark };
            }

        } else { // SHORT
            // Update low-water mark
            if (currentPrice < state.highWaterMark) {
                state.highWaterMark = currentPrice;
            }

            // Ratchet stop down: new stop = lowWaterMark + ATR × multiplier
            const candidateStop = state.highWaterMark + atrDistance;
            if (candidateStop < state.currentStop) {
                const oldStop = state.currentStop;
                state.currentStop = candidateStop;
                logger.debug({
                    symbol, oldStop: oldStop.toFixed(2), newStop: candidateStop.toFixed(2),
                    lwm: state.highWaterMark.toFixed(2),
                }, '📉 Trailing stop ratcheted down');
            }

            // Check if stop is triggered
            if (currentPrice >= state.currentStop) {
                logger.info({
                    symbol, currentPrice, stopPrice: state.currentStop,
                    pnlPct: ((state.entryPrice - state.currentStop) / state.entryPrice * 100).toFixed(2),
                }, '🔔 Trailing stop triggered (SHORT)');
                return { triggered: true, newStop: state.currentStop, highWaterMark: state.highWaterMark };
            }
        }

        return { triggered: false, newStop: state.currentStop, highWaterMark: state.highWaterMark };
    }

    /**
     * Remove a stop (position closed).
     * @param {string} symbol
     */
    removeStop(symbol) {
        this._stops.delete(symbol);
    }

    /**
     * Get current stop state for a symbol.
     * @param {string} symbol
     * @returns {TrailingStopState | undefined}
     */
    getStop(symbol) {
        return this._stops.get(symbol);
    }

    /**
     * Get all active stops (for persistence).
     * @returns {Object}
     */
    serialize() {
        return Object.fromEntries(this._stops);
    }

    /**
     * Restore stops from serialized data.
     * @param {Object} data
     */
    restore(data) {
        for (const [symbol, state] of Object.entries(data)) {
            this._stops.set(symbol, state);
        }
        if (this._stops.size > 0) {
            logger.info({ symbols: [...this._stops.keys()] }, '📂 Trailing stops restored');
        }
    }
}
