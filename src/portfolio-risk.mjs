// ============================================================
// portfolio-risk.mjs — Portfolio-Level Risk Management
// Monitors aggregate exposure, cross-position correlation,
// and portfolio-wide VAR (Value at Risk).
// ============================================================

import logger from './logger.mjs';

/**
 * @typedef {Object} PositionExposure
 * @property {string}  symbol
 * @property {string}  side
 * @property {number}  notionalValue  - qty × price
 * @property {number}  unrealizedPnL
 * @property {number}  weightPct      - % of portfolio
 */

export class PortfolioRiskManager {
    /**
     * @param {object} opts
     * @param {number} opts.maxTotalExposurePct  - Max total notional as % of portfolio (default 300 = 3× leverage)
     * @param {number} opts.maxCorrelatedPct     - Max exposure in correlated assets (default 100%)
     * @param {number} opts.maxSingleAssetPct    - Max single asset exposure (default 50%)
     * @param {number} opts.maxOpenPositions      - Max concurrent positions (default 5)
     */
    constructor(opts) {
        this.maxTotalExposurePct = opts.maxTotalExposurePct ?? 300;
        this.maxCorrelatedPct = opts.maxCorrelatedPct ?? 100;
        this.maxSingleAssetPct = opts.maxSingleAssetPct ?? 50;
        this.maxOpenPositions = opts.maxOpenPositions ?? 5;

        // Simplified correlation groups (assets that tend to move together)
        this._correlationGroups = new Map([
            ['LARGE_CAP', ['BTCUSDT', 'ETHUSDT']],
            ['ALT_L1', ['SOLUSDT', 'AVAXUSDT', 'DOTUSDTXRPUSDT', 'ADAUSDT']],
            ['DEFI', ['UNIUSDT', 'AAVEUSDT', 'LINKUSDT', 'MKRUSDT']],
            ['MEME', ['DOGEUSDT', 'SHIBUSDT', 'PEPEUSDT']],
        ]);

        logger.info({
            maxTotalExposure: this.maxTotalExposurePct + '%',
            maxSingleAsset: this.maxSingleAssetPct + '%',
            maxPositions: this.maxOpenPositions,
        }, '📊 Portfolio risk manager initialized');
    }

    /**
     * Evaluate whether a new position is allowed given current portfolio state.
     * @param {object} params
     * @param {string} params.symbol
     * @param {number} params.notionalValue     - Proposed position notional
     * @param {number} params.portfolioBalance
     * @param {Map<string, { symbol: string, side: string, entryPrice: number, size: number }>} params.activePositions
     * @param {Map<string, number>} [params.currentPrices] - Current prices for position valuation
     * @returns {{ allowed: boolean, reason: string, exposure: object }}
     */
    evaluate({ symbol, notionalValue, portfolioBalance, activePositions, currentPrices }) {
        const exposures = this._calculateExposures(activePositions, currentPrices ?? new Map(), portfolioBalance);

        // 1. Max open positions check
        if (activePositions.size >= this.maxOpenPositions) {
            return {
                allowed: false,
                reason: `Max open positions (${this.maxOpenPositions}) reached`,
                exposure: exposures.summary,
            };
        }

        // 2. Total exposure check
        const newTotalNotional = exposures.totalNotional + notionalValue;
        const newTotalExposurePct = (newTotalNotional / portfolioBalance) * 100;
        if (newTotalExposurePct > this.maxTotalExposurePct) {
            return {
                allowed: false,
                reason: `Total exposure ${newTotalExposurePct.toFixed(1)}% would exceed max ${this.maxTotalExposurePct}%`,
                exposure: exposures.summary,
            };
        }

        // 3. Single asset concentration check
        const existingAssetNotional = exposures.bySymbol.get(symbol) ?? 0;
        const newAssetExposurePct = ((existingAssetNotional + notionalValue) / portfolioBalance) * 100;
        if (newAssetExposurePct > this.maxSingleAssetPct) {
            return {
                allowed: false,
                reason: `${symbol} exposure ${newAssetExposurePct.toFixed(1)}% would exceed max ${this.maxSingleAssetPct}%`,
                exposure: exposures.summary,
            };
        }

        // 4. Correlation group check
        const group = this._getCorrelationGroup(symbol);
        if (group) {
            const groupNotional = exposures.byGroup.get(group) ?? 0;
            const newGroupPct = ((groupNotional + notionalValue) / portfolioBalance) * 100;
            if (newGroupPct > this.maxCorrelatedPct) {
                return {
                    allowed: false,
                    reason: `Correlated group '${group}' exposure ${newGroupPct.toFixed(1)}% would exceed max ${this.maxCorrelatedPct}%`,
                    exposure: exposures.summary,
                };
            }
        }

        return {
            allowed: true,
            reason: `Position allowed — total exposure: ${newTotalExposurePct.toFixed(1)}%`,
            exposure: exposures.summary,
        };
    }

    /**
     * Get current portfolio exposure breakdown.
     * @param {Map}    activePositions
     * @param {Map}    currentPrices
     * @param {number} portfolioBalance
     */
    getExposureReport(activePositions, currentPrices, portfolioBalance) {
        return this._calculateExposures(activePositions, currentPrices, portfolioBalance);
    }

    /**
     * Calculate all exposure metrics.
     */
    _calculateExposures(activePositions, currentPrices, portfolioBalance) {
        const bySymbol = new Map();
        const byGroup = new Map();
        const positions = [];
        let totalNotional = 0;
        let totalUnrealized = 0;
        let longExposure = 0;
        let shortExposure = 0;

        for (const [symbol, pos] of activePositions) {
            const currentPrice = currentPrices.get(symbol) ?? pos.entryPrice;
            const notional = pos.size * currentPrice;
            const unrealized = pos.side === 'LONG'
                ? (currentPrice - pos.entryPrice) * pos.size
                : (pos.entryPrice - currentPrice) * pos.size;

            totalNotional += notional;
            totalUnrealized += unrealized;

            if (pos.side === 'LONG') longExposure += notional;
            else shortExposure += notional;

            bySymbol.set(symbol, (bySymbol.get(symbol) ?? 0) + notional);

            const group = this._getCorrelationGroup(symbol);
            if (group) {
                byGroup.set(group, (byGroup.get(group) ?? 0) + notional);
            }

            positions.push({
                symbol,
                side: pos.side,
                notionalValue: notional,
                unrealizedPnL: unrealized,
                weightPct: portfolioBalance > 0 ? (notional / portfolioBalance * 100) : 0,
            });
        }

        return {
            totalNotional,
            totalUnrealized,
            longExposure,
            shortExposure,
            netExposure: longExposure - shortExposure,
            totalExposurePct: portfolioBalance > 0 ? (totalNotional / portfolioBalance * 100) : 0,
            bySymbol,
            byGroup,
            positions,
            summary: {
                totalExposurePct: portfolioBalance > 0 ? (totalNotional / portfolioBalance * 100).toFixed(1) + '%' : '0%',
                openPositions: activePositions.size,
                longExposure: longExposure.toFixed(2),
                shortExposure: shortExposure.toFixed(2),
                netExposure: (longExposure - shortExposure).toFixed(2),
                unrealizedPnL: totalUnrealized.toFixed(2),
            },
        };
    }

    /**
     * Get the correlation group for a symbol.
     * @param {string} symbol
     * @returns {string | null}
     */
    _getCorrelationGroup(symbol) {
        for (const [group, symbols] of this._correlationGroups) {
            if (symbols.includes(symbol)) return group;
        }
        return null;
    }

    /**
     * Register a custom correlation group.
     * @param {string}   groupName
     * @param {string[]} symbols
     */
    addCorrelationGroup(groupName, symbols) {
        this._correlationGroups.set(groupName, symbols);
    }
}
