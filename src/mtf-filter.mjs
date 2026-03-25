// ============================================================
// mtf-filter.mjs — Multi-Timeframe Trend Filter
// Connects to a higher-timeframe kline WS to determine
// the prevailing trend direction. Entry signals on the
// lower timeframe are only allowed when aligned with the
// higher-timeframe trend.
// ============================================================

import WebSocket from 'ws';
import { BINANCE_WS_BASE } from './constants.mjs';
import logger from './logger.mjs';

/**
 * Calculate Exponential Moving Average.
 * @param {number[]} values - Array of values (oldest first)
 * @param {number}   period
 * @returns {number} Current EMA value
 */
function calcEMA(values, period) {
    if (values.length === 0) return 0;
    if (values.length < period) {
        return values.reduce((a, b) => a + b, 0) / values.length;
    }

    const k = 2 / (period + 1);
    let ema = values.slice(0, period).reduce((a, b) => a + b, 0) / period;

    for (let i = period; i < values.length; i++) {
        ema = values[i] * k + ema * (1 - k);
    }

    return ema;
}

/**
 * @typedef {'BULLISH' | 'BEARISH' | 'NEUTRAL'} TrendDirection
 */

export class MultiTimeframeFilter {
    /**
     * @param {object} opts
     * @param {string[]} opts.symbols
     * @param {string}   opts.htfInterval - Higher timeframe interval (e.g. '1h', '4h')
     * @param {number}   opts.emaPeriod   - EMA period for trend detection (default 50)
     */
    constructor(opts) {
        this.symbols = opts.symbols;
        this.htfInterval = opts.htfInterval;
        this.emaPeriod = opts.emaPeriod ?? 50;

        /** @type {Map<string, number[]>} closes per symbol */
        this._closes = new Map();
        /** @type {Map<string, TrendDirection>} */
        this._trends = new Map();
        /** @type {Map<string, WebSocket>} */
        this._sockets = new Map();
        /** @type {Map<string, NodeJS.Timeout>} */
        this._pingIntervals = new Map();
        this._running = false;

        // Initialize
        for (const sym of this.symbols) {
            this._closes.set(sym, []);
            this._trends.set(sym, 'NEUTRAL');
        }
    }

    /** Start higher-TF WebSocket streams. */
    start() {
        this._running = true;
        for (const symbol of this.symbols) {
            this._connectWS(symbol);
        }
        logger.info({ symbols: this.symbols, htfInterval: this.htfInterval, emaPeriod: this.emaPeriod },
            'Multi-timeframe filter started');
    }

    /** Stop all WS connections. */
    stop() {
        this._running = false;
        for (const [, ws] of this._sockets) {
            ws.close();
        }
        this._sockets.clear();
        for (const [, interval] of this._pingIntervals) {
            clearInterval(interval);
        }
        this._pingIntervals.clear();
    }

    /**
     * Check if a signal is aligned with the higher-TF trend.
     * @param {string} symbol
     * @param {string} signalType - e.g. 'LONG_ENTRY', 'SHORT_ENTRY'
     * @returns {{ allowed: boolean, trend: TrendDirection, reason: string }}
     */
    checkAlignment(symbol, signalType) {
        const trend = this._trends.get(symbol) ?? 'NEUTRAL';

        if (trend === 'NEUTRAL') {
            return { allowed: true, trend, reason: 'HTF trend neutral — allowing signal' };
        }

        if (signalType === 'LONG_ENTRY' && trend === 'BEARISH') {
            return { allowed: false, trend, reason: `LONG blocked — HTF (${this.htfInterval}) trend is BEARISH` };
        }

        if (signalType === 'SHORT_ENTRY' && trend === 'BULLISH') {
            return { allowed: false, trend, reason: `SHORT blocked — HTF (${this.htfInterval}) trend is BULLISH` };
        }

        return { allowed: true, trend, reason: `Signal aligned with HTF trend (${trend})` };
    }

    /**
     * Get the current trend for a symbol.
     * @param {string} symbol
     * @returns {TrendDirection}
     */
    getTrend(symbol) {
        return this._trends.get(symbol) ?? 'NEUTRAL';
    }

    /**
     * Inject closes for testing (bypasses WS).
     * @param {string}   symbol
     * @param {number[]} closes
     */
    injectCloses(symbol, closes) {
        this._closes.set(symbol, closes);
        this._updateTrend(symbol);
    }

    /** @param {string} symbol */
    _connectWS(symbol) {
        const stream = `${symbol.toLowerCase()}@kline_${this.htfInterval}`;
        const url = `${BINANCE_WS_BASE}/${stream}`;

        const ws = new WebSocket(url);
        this._sockets.set(symbol, ws);

        ws.on('open', () => {
            logger.info({ symbol, htfInterval: this.htfInterval }, 'HTF WebSocket connected');
            const pingInterval = setInterval(() => {
                if (ws.readyState === WebSocket.OPEN) ws.ping();
            }, 3 * 60 * 1000);
            this._pingIntervals.set(symbol, pingInterval);
        });

        ws.on('message', (raw) => {
            try {
                const msg = JSON.parse(raw.toString());
                const k = msg.k;
                if (!k || !k.x) return; // only closed candles

                const close = parseFloat(k.c);
                const closes = this._closes.get(symbol);
                closes.push(close);

                // Keep a buffer of emaPeriod + 20
                if (closes.length > this.emaPeriod + 20) {
                    closes.splice(0, closes.length - this.emaPeriod - 10);
                }

                this._updateTrend(symbol);
            } catch (err) {
                logger.error({ err, symbol }, 'HTF WS parse error');
            }
        });

        ws.on('close', () => {
            const pi = this._pingIntervals.get(symbol);
            if (pi) { clearInterval(pi); this._pingIntervals.delete(symbol); }
            this._sockets.delete(symbol);
            if (this._running) {
                setTimeout(() => this._connectWS(symbol), 5000);
            }
        });

        ws.on('error', (err) => {
            logger.error({ err, symbol }, 'HTF WS error');
        });
    }

    /** @param {string} symbol */
    _updateTrend(symbol) {
        const closes = this._closes.get(symbol);
        if (closes.length < 3) {
            this._trends.set(symbol, 'NEUTRAL');
            return;
        }

        const ema = calcEMA(closes, this.emaPeriod);
        const lastClose = closes[closes.length - 1];

        // Trend: price above EMA = BULLISH, below = BEARISH
        // Add a 0.1% buffer to avoid whipsaw on EMA crossovers
        const buffer = ema * 0.001;

        /** @type {TrendDirection} */
        let trend;
        if (lastClose > ema + buffer) {
            trend = 'BULLISH';
        } else if (lastClose < ema - buffer) {
            trend = 'BEARISH';
        } else {
            trend = 'NEUTRAL';
        }

        const prevTrend = this._trends.get(symbol);
        if (trend !== prevTrend) {
            logger.info({
                symbol, prevTrend, newTrend: trend,
                ema: ema.toFixed(2), lastClose: lastClose.toFixed(2),
            }, `📊 HTF trend changed: ${prevTrend} → ${trend}`);
        }

        this._trends.set(symbol, trend);
    }
}
