// ============================================================
// grid-trading.mjs — Grid Trading Strategy
// Places a grid of virtual buy/sell levels around a central
// price. Profits from range-bound oscillation.
// ============================================================

import { BaseStrategy } from '../../src/strategy-base.mjs';
import { SignalType } from '../../src/constants.mjs';
import logger from '../../src/logger.mjs';

export class GridTradingStrategy extends BaseStrategy {
    /**
     * @param {object} opts
     * @param {string[]} opts.symbols
     * @param {number}   opts.gridLevels    - Number of grid levels above/below (default 5)
     * @param {number}   opts.gridSpacingPct - Spacing between levels as % (default 0.5)
     * @param {number}   opts.smaPeriod      - SMA period for central price (default 50)
     */
    constructor(opts) {
        super({ name: 'grid-trading', symbols: opts.symbols });
        this.gridLevels = opts.gridLevels ?? 5;
        this.gridSpacingPct = opts.gridSpacingPct ?? 0.5;
        this.smaPeriod = opts.smaPeriod ?? 50;

        /** @type {Map<string, { levels: number[], lastTriggered: number, centralPrice: number }>} */
        this._grids = new Map();
        /** @type {Map<string, Set<number>>} tracks which levels have been triggered */
        this._triggeredLevels = new Map();
    }

    /**
     * Evaluate grid conditions.
     * @param {string} symbol
     * @param {import('../../src/types.mjs').Candle[]} candles
     */
    evaluate(symbol, candles) {
        if (candles.length < this.smaPeriod) return;

        const closes = candles.map(c => c.close);
        const latest = candles[candles.length - 1];
        const prevClose = closes[closes.length - 2];

        // Calculate central price (SMA)
        const sma = closes.slice(-this.smaPeriod).reduce((a, b) => a + b, 0) / this.smaPeriod;

        // Build or rebuild grid if central price moved >2%
        let grid = this._grids.get(symbol);
        if (!grid || Math.abs(sma - grid.centralPrice) / grid.centralPrice > 0.02) {
            grid = this._buildGrid(symbol, sma);
        }

        if (!this._triggeredLevels.has(symbol)) {
            this._triggeredLevels.set(symbol, new Set());
        }
        const triggered = this._triggeredLevels.get(symbol);

        // Check if price crossed any grid levels
        for (const level of grid.levels) {
            if (triggered.has(level)) continue; // already triggered

            // Price crossed below a buy level → LONG
            if (level < sma && prevClose > level && latest.close <= level) {
                triggered.add(level);
                const stopLoss = level * (1 - this.gridSpacingPct * 2 / 100);
                this.emitSignal({
                    type: SignalType.LONG_ENTRY,
                    symbol,
                    price: latest.close,
                    stopLoss,
                    confidence: 0.6,
                    volume: latest.volume,
                    avgVolume: 0,
                    rsi: 50,
                    timestamp: Date.now(),
                });
            }

            // Price crossed above a sell level → SHORT (or take profit)
            if (level > sma && prevClose < level && latest.close >= level) {
                triggered.add(level);
                const stopLoss = level * (1 + this.gridSpacingPct * 2 / 100);

                // Emit as LONG_EXIT (take profit) if we had a grid buy below
                this.emitSignal({
                    type: SignalType.LONG_EXIT,
                    symbol,
                    price: latest.close,
                    stopLoss: 0,
                    confidence: 0.6,
                    volume: latest.volume,
                    avgVolume: 0,
                    rsi: 50,
                    timestamp: Date.now(),
                });
            }
        }

        // Reset triggered levels when price returns to center (within 1 spacing)
        if (Math.abs(latest.close - sma) / sma < this.gridSpacingPct / 100) {
            triggered.clear();
        }
    }

    /**
     * Build grid levels around a central price.
     * @param {string} symbol
     * @param {number} centralPrice
     * @returns {{ levels: number[], centralPrice: number, lastTriggered: number }}
     */
    _buildGrid(symbol, centralPrice) {
        const levels = [];
        for (let i = 1; i <= this.gridLevels; i++) {
            const offset = centralPrice * (this.gridSpacingPct * i / 100);
            levels.push(centralPrice + offset); // sell levels
            levels.push(centralPrice - offset); // buy levels
        }
        levels.sort((a, b) => a - b);

        const grid = { levels, centralPrice, lastTriggered: Date.now() };
        this._grids.set(symbol, grid);
        this._triggeredLevels.set(symbol, new Set());

        logger.info({
            symbol, centralPrice: centralPrice.toFixed(2),
            gridLevels: this.gridLevels, spacing: this.gridSpacingPct + '%',
            buyLevels: levels.filter(l => l < centralPrice).map(l => l.toFixed(2)),
            sellLevels: levels.filter(l => l > centralPrice).map(l => l.toFixed(2)),
        }, '🔲 Grid built');

        return grid;
    }
}
