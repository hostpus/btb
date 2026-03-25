// ============================================================
// firewall.mjs — Risk Firewall Skill runtime
// Intercepts all trade signals, enforces position sizing,
// and implements a hard daily drawdown kill-switch.
// ============================================================

import { EventEmitter } from 'events';
import { RiskDecision, AlertType } from '../../../src/constants.mjs';
import logger from '../../../src/logger.mjs';

export class RiskFirewall extends EventEmitter {
    /**
     * @param {object} opts
     * @param {number} opts.riskPerTradePct     - Max % of portfolio to risk per trade (e.g. 1.5)
     * @param {number} opts.maxDailyDrawdownPct - Hard daily drawdown limit (e.g. 5)
     * @param {number} opts.portfolioBalance    - Current portfolio balance in quote currency
     */
    constructor(opts) {
        super();
        this.riskPerTradePct = opts.riskPerTradePct;
        this.maxDailyDrawdownPct = opts.maxDailyDrawdownPct;
        this.portfolioBalance = opts.portfolioBalance;

        // --- Daily tracking ---
        this._dailyStartBalance = opts.portfolioBalance;
        this._dailyPnL = 0;
        this._tradeLog = [];
        this._killSwitch = false;
        this._dayStart = this._startOfDayUTC();

        logger.info({
            riskPerTradePct: this.riskPerTradePct,
            maxDailyDrawdownPct: this.maxDailyDrawdownPct,
            portfolioBalance: this.portfolioBalance,
        }, 'Risk firewall initialized');
    }

    /** @returns {boolean} Whether the kill-switch has been activated */
    get isKilled() { return this._killSwitch; }

    /**
     * Evaluate a signal against risk rules.
     * @param {import('../../../src/types.mjs').Signal} signal
     * @returns {import('../../../src/types.mjs').RiskResult}
     */
    evaluate(signal) {
        // --- Check day rollover ---
        this._checkDayRollover();

        // --- Kill switch check ---
        if (this._killSwitch) {
            const result = this._reject(signal, `KILL SWITCH ACTIVE — daily drawdown limit (${this.maxDailyDrawdownPct}%) breached. All trading halted.`);
            logger.error({ result }, '🛑 Signal rejected — kill switch active');
            return result;
        }

        // --- Validate the signal has required fields ---
        if (!signal.price || signal.price <= 0) {
            return this._reject(signal, `Invalid entry price: ${signal.price}`);
        }

        if (!signal.stopLoss || signal.stopLoss <= 0) {
            return this._reject(signal, `Invalid stop-loss: ${signal.stopLoss}`);
        }

        // --- Calculate risk per trade ---
        const riskAmount = this.portfolioBalance * (this.riskPerTradePct / 100);
        const priceDelta = Math.abs(signal.price - signal.stopLoss);

        if (priceDelta === 0) {
            return this._reject(signal, 'Stop-loss equals entry price — infinite position size.');
        }

        const positionSize = riskAmount / priceDelta;
        const positionValue = positionSize * signal.price;

        // --- Sanity: cap max leverage at 3x portfolio (configurable) ---
        const maxLeverage = 3;
        if (positionValue > this.portfolioBalance * maxLeverage) {
            return this._reject(signal, `Position value ($${positionValue.toFixed(2)}) exceeds ${maxLeverage}x portfolio leverage ($${(this.portfolioBalance * maxLeverage).toFixed(2)}).`);
        }

        // --- Check remaining daily drawdown budget ---
        const dailyDrawdownUsed = Math.abs(Math.min(this._dailyPnL, 0));
        const maxDrawdownAmount = this._dailyStartBalance * (this.maxDailyDrawdownPct / 100);
        const remainingBudget = maxDrawdownAmount - dailyDrawdownUsed;

        if (riskAmount > remainingBudget) {
            return this._reject(signal, `Risk amount ($${riskAmount.toFixed(2)}) exceeds remaining daily drawdown budget ($${remainingBudget.toFixed(2)}). Approaching kill-switch threshold.`);
        }

        // --- Calculate take-profit (2:1 R:R ratio) ---
        const direction = signal.price > signal.stopLoss ? 1 : -1;
        const takeProfitPrice = signal.price + direction * priceDelta * 2;

        /** @type {import('../../../src/types.mjs').RiskResult} */
        const result = {
            decision: RiskDecision.APPROVED,
            adjustedPositionSize: parseFloat(positionSize.toFixed(6)),
            stopLossPrice: signal.stopLoss,
            takeProfitPrice: parseFloat(takeProfitPrice.toFixed(2)),
            riskAmount: parseFloat(riskAmount.toFixed(2)),
            reason: `Approved — risk $${riskAmount.toFixed(2)} (${this.riskPerTradePct}%), position ${positionSize.toFixed(6)} units.`,
            originalSignal: signal,
        };

        logger.info({ result }, '✅ Signal approved by risk firewall');
        return result;
    }

    /**
     * Record a realized P&L from a closed trade.
     * Triggers kill-switch if daily drawdown limit is breached.
     * @param {number} pnl - Realized P&L in quote currency
     * @param {string} symbol
     */
    recordPnL(pnl, symbol) {
        this._dailyPnL += pnl;
        this._tradeLog.push({ symbol, pnl, timestamp: Date.now() });

        // Update portfolio balance
        this.portfolioBalance += pnl;

        logger.info({ pnl, dailyPnL: this._dailyPnL, portfolioBalance: this.portfolioBalance, symbol }, 'P&L recorded');

        // Check drawdown
        const drawdownPct = (Math.abs(Math.min(this._dailyPnL, 0)) / this._dailyStartBalance) * 100;

        if (drawdownPct >= this.maxDailyDrawdownPct) {
            this._killSwitch = true;
            logger.error({ drawdownPct, maxDailyDrawdownPct: this.maxDailyDrawdownPct }, '🛑 KILL SWITCH ACTIVATED — daily drawdown limit breached');
            this.emit('shutdown', {
                type: AlertType.KILL_SWITCH_ACTIVATED,
                message: `Daily drawdown ${drawdownPct.toFixed(2)}% exceeds limit ${this.maxDailyDrawdownPct}%. All trading halted.`,
                dailyPnL: this._dailyPnL,
                drawdownPct,
                portfolioBalance: this.portfolioBalance,
                timestamp: Date.now(),
            });
        }
    }

    /**
     * Get the current day's P&L summary.
     * @returns {import('../../../src/types.mjs').PnLSummary}
     */
    getDailySummary() {
        const wins = this._tradeLog.filter((t) => t.pnl > 0);
        const losses = this._tradeLog.filter((t) => t.pnl <= 0);

        return {
            date: new Date().toISOString().split('T')[0],
            totalTrades: this._tradeLog.length,
            winCount: wins.length,
            lossCount: losses.length,
            winRate: this._tradeLog.length > 0 ? wins.length / this._tradeLog.length : 0,
            grossProfit: wins.reduce((s, t) => s + t.pnl, 0),
            grossLoss: losses.reduce((s, t) => s + t.pnl, 0),
            netPnL: this._dailyPnL,
            maxDrawdown: Math.abs(Math.min(this._dailyPnL, 0)),
            bestTrade: wins.length > 0 ? `${wins.sort((a, b) => b.pnl - a.pnl)[0].symbol} +$${wins[0].pnl.toFixed(2)}` : 'N/A',
            worstTrade: losses.length > 0 ? `${losses.sort((a, b) => a.pnl - b.pnl)[0].symbol} $${losses[0].pnl.toFixed(2)}` : 'N/A',
        };
    }

    /**
     * Update the current portfolio balance (e.g., after fetching from Binance).
     * @param {number} balance
     */
    updateBalance(balance) {
        this.portfolioBalance = balance;
        logger.info({ balance }, 'Portfolio balance updated');
    }

    // --- Private helpers ---

    /**
     * @param {import('../../../src/types.mjs').Signal} signal
     * @param {string} reason
     * @returns {import('../../../src/types.mjs').RiskResult}
     */
    _reject(signal, reason) {
        return {
            decision: RiskDecision.REJECTED,
            adjustedPositionSize: 0,
            stopLossPrice: signal.stopLoss,
            takeProfitPrice: 0,
            riskAmount: 0,
            reason,
            originalSignal: signal,
        };
    }

    /** Reset daily counters at UTC midnight. */
    _checkDayRollover() {
        const now = this._startOfDayUTC();
        if (now > this._dayStart) {
            logger.info({ previousDayPnL: this._dailyPnL }, '📅 Day rollover — resetting daily counters');
            this._dayStart = now;
            this._dailyStartBalance = this.portfolioBalance;
            this._dailyPnL = 0;
            this._tradeLog = [];
            this._killSwitch = false;
        }
    }

    /** @returns {number} Epoch ms of the start of today (UTC midnight) */
    _startOfDayUTC() {
        const now = new Date();
        return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    }
}

// --- CLI standalone mode ---
if (process.argv.includes('--test')) {
    const firewall = new RiskFirewall({
        riskPerTradePct: 1.5,
        maxDailyDrawdownPct: 5,
        portfolioBalance: 10000,
    });

    // Test with a synthetic signal
    const testSignal = {
        type: 'LONG_ENTRY', symbol: 'BTCUSDT', price: 50000,
        stopLoss: 49000, confidence: 0.8, volume: 100,
        avgVolume: 50, rsi: 55, timestamp: Date.now(),
    };

    const result = firewall.evaluate(testSignal);
    console.log(JSON.stringify(result, null, 2));
}
