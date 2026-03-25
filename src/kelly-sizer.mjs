// ============================================================
// kelly-sizer.mjs — Kelly Criterion Position Sizing
// Dynamically sizes positions based on edge magnitude:
//   Higher win-rate + higher avg win/loss → larger position.
//   Uses half-Kelly for safety (fractional Kelly).
// ============================================================

import logger from './logger.mjs';

/**
 * Calculate full Kelly fraction.
 * f* = (bp - q) / b
 * where:
 *   b = odds (avg win / avg loss)
 *   p = probability of winning
 *   q = 1 - p
 *
 * @param {number} winRate   - Win probability (0-1)
 * @param {number} avgWin    - Average winning trade amount
 * @param {number} avgLoss   - Average losing trade amount (positive)
 * @returns {number} Kelly fraction (0-1)
 */
export function kellyFraction(winRate, avgWin, avgLoss) {
    if (avgLoss <= 0 || winRate <= 0 || winRate >= 1) return 0;

    const b = avgWin / avgLoss; // odds ratio
    const p = winRate;
    const q = 1 - p;

    const kelly = (b * p - q) / b;

    // Clamp to [0, 1] — negative Kelly means don't bet
    return Math.max(0, Math.min(1, kelly));
}

/**
 * Dynamic position sizer using Kelly Criterion.
 */
export class KellySizer {
    /**
     * @param {object} opts
     * @param {number} opts.fraction      - Kelly fraction to use (default 0.5 = half-Kelly)
     * @param {number} opts.minTradesReq  - Min trades before using Kelly (default 20)
     * @param {number} opts.maxRiskPct    - Hard cap on risk % per trade (default 3)
     * @param {number} opts.minRiskPct    - Minimum risk % (default 0.5)
     * @param {number} opts.lookbackTrades - Number of recent trades for stats (default 50)
     */
    constructor(opts = {}) {
        this.fraction = opts.fraction ?? 0.5;      // half-Kelly (safer)
        this.minTradesReq = opts.minTradesReq ?? 20;
        this.maxRiskPct = opts.maxRiskPct ?? 3;
        this.minRiskPct = opts.minRiskPct ?? 0.5;
        this.lookbackTrades = opts.lookbackTrades ?? 50;

        /** @type {Array<{pnl: number, timestamp: number}>} */
        this._tradeHistory = [];

        logger.info({
            fraction: this.fraction,
            minTrades: this.minTradesReq,
            maxRisk: this.maxRiskPct + '%',
        }, '📐 Kelly sizer initialized');
    }

    /**
     * Record a completed trade result.
     * @param {number} pnl
     */
    recordTrade(pnl) {
        this._tradeHistory.push({ pnl, timestamp: Date.now() });
        // Keep only the lookback window
        if (this._tradeHistory.length > this.lookbackTrades * 2) {
            this._tradeHistory = this._tradeHistory.slice(-this.lookbackTrades);
        }
    }

    /**
     * Calculate the optimal risk percentage for the next trade.
     * @param {number} baseRiskPct - Fallback risk % if not enough data
     * @param {number} [confidence] - Signal confidence (0-1), scales the Kelly output
     * @returns {{ riskPct: number, kellyRaw: number, source: string, stats: object }}
     */
    getOptimalRisk(baseRiskPct, confidence = 1.0) {
        const recent = this._tradeHistory.slice(-this.lookbackTrades);

        // Not enough data — use base risk
        if (recent.length < this.minTradesReq) {
            return {
                riskPct: baseRiskPct,
                kellyRaw: 0,
                source: `base (${recent.length}/${this.minTradesReq} trades)`,
                stats: { trades: recent.length, winRate: 0, avgWin: 0, avgLoss: 0 },
            };
        }

        // Calculate stats
        const wins = recent.filter(t => t.pnl > 0);
        const losses = recent.filter(t => t.pnl <= 0);
        const winRate = wins.length / recent.length;
        const avgWin = wins.length > 0 ? wins.reduce((s, t) => s + t.pnl, 0) / wins.length : 0;
        const avgLoss = losses.length > 0 ? Math.abs(losses.reduce((s, t) => s + t.pnl, 0) / losses.length) : 0;

        // Kelly calculation
        const kellyRaw = kellyFraction(winRate, avgWin, avgLoss);
        const halfKelly = kellyRaw * this.fraction;

        // Scale by signal confidence
        const scaled = halfKelly * confidence * 100; // convert to percentage

        // Clamp within bounds
        const riskPct = Math.max(this.minRiskPct, Math.min(this.maxRiskPct, scaled));

        // If Kelly says don't bet (negative edge), use minimum
        const finalRisk = kellyRaw <= 0 ? this.minRiskPct : riskPct;

        return {
            riskPct: parseFloat(finalRisk.toFixed(2)),
            kellyRaw: parseFloat(kellyRaw.toFixed(4)),
            source: kellyRaw <= 0 ? 'negative-edge (min)' : `Kelly×${this.fraction}`,
            stats: {
                trades: recent.length,
                winRate: parseFloat(winRate.toFixed(3)),
                avgWin: parseFloat(avgWin.toFixed(2)),
                avgLoss: parseFloat(avgLoss.toFixed(2)),
                odds: avgLoss > 0 ? parseFloat((avgWin / avgLoss).toFixed(2)) : 0,
            },
        };
    }

    /**
     * Restore trade history from persisted data.
     * @param {Array<{pnl: number, timestamp: number}>} trades
     */
    restore(trades) {
        this._tradeHistory = trades ?? [];
    }

    /**
     * Serialize for persistence.
     */
    serialize() {
        return this._tradeHistory.slice(-this.lookbackTrades);
    }
}
