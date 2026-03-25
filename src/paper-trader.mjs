// ============================================================
// paper-trader.mjs — Paper-trading mode
// Tracks virtual P&L against live prices without touching
// real balance. Uses the same pipeline but with a virtual
// portfolio that simulates fills at current market price.
// ============================================================

import { EventEmitter } from 'events';
import logger from './logger.mjs';

/**
 * @typedef {Object} PaperPosition
 * @property {string}  symbol
 * @property {string}  side
 * @property {number}  entryPrice
 * @property {number}  size
 * @property {number}  timestamp
 * @property {number}  unrealizedPnL
 */

export class PaperTrader extends EventEmitter {
    /**
     * @param {object} opts
     * @param {number} opts.initialBalance
     */
    constructor(opts) {
        super();
        this.initialBalance = opts.initialBalance ?? 10000;
        this.balance = this.initialBalance;
        /** @type {Map<string, PaperPosition>} */
        this._positions = new Map();
        /** @type {Array<{symbol: string, side: string, entryPrice: number, exitPrice: number, size: number, pnl: number, timestamp: number}>} */
        this._tradeLog = [];

        logger.info({ initialBalance: this.balance }, '📄 Paper trader initialized');
    }

    /**
     * Simulate opening a position.
     * @param {string} symbol
     * @param {string} side     - 'LONG' or 'SHORT'
     * @param {number} price    - Current market price
     * @param {number} quantity
     * @returns {object} Simulated order response
     */
    openPosition(symbol, side, price, quantity) {
        if (this._positions.has(symbol)) {
            logger.warn({ symbol }, 'Paper: already in position');
            return null;
        }

        /** @type {PaperPosition} */
        const position = {
            symbol, side, entryPrice: price,
            size: quantity, timestamp: Date.now(), unrealizedPnL: 0,
        };

        this._positions.set(symbol, position);

        const notionalValue = price * quantity;
        this.balance -= notionalValue * 0.001; // simulate 0.1% commission

        logger.info({
            symbol, side, price, quantity,
            balance: this.balance.toFixed(2),
        }, '📄 Paper position opened');

        return {
            orderId: `PAPER_${Date.now()}`,
            symbol, status: 'FILLED',
            executedQty: quantity,
            avgPrice: price,
            timestamp: Date.now(),
            isDryRun: false,
            isPaper: true,
        };
    }

    /**
     * Simulate closing a position.
     * @param {string} symbol
     * @param {number} exitPrice
     * @returns {{ pnl: number, orderResponse: object } | null}
     */
    closePosition(symbol, exitPrice) {
        const pos = this._positions.get(symbol);
        if (!pos) return null;

        const grossPnL = pos.side === 'LONG'
            ? (exitPrice - pos.entryPrice) * pos.size
            : (pos.entryPrice - exitPrice) * pos.size;

        // Commission on exit
        const commission = exitPrice * pos.size * 0.001;
        const netPnL = grossPnL - commission;

        this.balance += netPnL;
        this._positions.delete(symbol);

        this._tradeLog.push({
            symbol, side: pos.side,
            entryPrice: pos.entryPrice, exitPrice,
            size: pos.size, pnl: netPnL,
            timestamp: Date.now(),
        });

        logger.info({
            symbol, grossPnL: grossPnL.toFixed(2), netPnL: netPnL.toFixed(2),
            commission: commission.toFixed(2), balance: this.balance.toFixed(2),
        }, `📄 Paper position closed — P&L: $${netPnL.toFixed(2)}`);

        return {
            pnl: netPnL,
            orderResponse: {
                orderId: `PAPER_EXIT_${Date.now()}`,
                symbol, status: 'FILLED',
                executedQty: pos.size,
                avgPrice: exitPrice,
                timestamp: Date.now(),
                isDryRun: false,
                isPaper: true,
            },
        };
    }

    /**
     * Update unrealized P&L for all positions at current prices.
     * @param {Map<string, number>} currentPrices - Map<symbol, price>
     */
    updatePrices(currentPrices) {
        for (const [symbol, pos] of this._positions) {
            const price = currentPrices.get(symbol);
            if (price) {
                pos.unrealizedPnL = pos.side === 'LONG'
                    ? (price - pos.entryPrice) * pos.size
                    : (pos.entryPrice - price) * pos.size;
            }
        }
    }

    /**
     * Get current paper trading summary.
     */
    getSummary() {
        const totalUnrealized = [...this._positions.values()].reduce((s, p) => s + p.unrealizedPnL, 0);
        const realizedPnL = this._tradeLog.reduce((s, t) => s + t.pnl, 0);
        const wins = this._tradeLog.filter(t => t.pnl > 0).length;
        const losses = this._tradeLog.filter(t => t.pnl <= 0).length;

        return {
            balance: this.balance,
            equity: this.balance + totalUnrealized,
            unrealizedPnL: totalUnrealized,
            realizedPnL,
            totalReturn: ((this.balance + totalUnrealized - this.initialBalance) / this.initialBalance * 100).toFixed(2) + '%',
            openPositions: this._positions.size,
            totalTrades: this._tradeLog.length,
            winRate: this._tradeLog.length > 0 ? ((wins / this._tradeLog.length) * 100).toFixed(1) + '%' : 'N/A',
        };
    }

    /** @returns {Map<string, PaperPosition>} */
    getPositions() { return new Map(this._positions); }

    /** @returns {Array} */
    getTradeLog() { return [...this._tradeLog]; }
}
