// ============================================================
// orderbook-signals.mjs — Order Book Microstructure Signals
// Analyzes Binance depth data (bid/ask) to detect:
//   - Bid/Ask imbalance (buying vs selling pressure)
//   - Large wall detection (support/resistance)
//   - Spread analysis
//   - VWAP deviation
// ============================================================

import { EventEmitter } from 'events';
import logger from './logger.mjs';

/**
 * @typedef {Object} DepthSnapshot
 * @property {Array<[string, string]>} bids - [[price, qty], ...]
 * @property {Array<[string, string]>} asks - [[price, qty], ...]
 */

/**
 * @typedef {Object} OrderBookSignal
 * @property {number} bidAskImbalance - >1 = buy pressure, <1 = sell pressure
 * @property {number} spreadBps      - Spread in basis points
 * @property {number} bidDepthUSD    - Total bid depth in USD (top N levels)
 * @property {number} askDepthUSD    - Total ask depth in USD
 * @property {number} vwapDeviation  - Current price deviation from VWAP in bps
 * @property {Array}  bidWalls       - Large bid walls detected
 * @property {Array}  askWalls       - Large ask walls detected
 * @property {string} bias           - 'BULLISH' | 'BEARISH' | 'NEUTRAL'
 */

export class OrderBookAnalyzer extends EventEmitter {
    /**
     * @param {object} opts
     * @param {number} opts.depthLevels       - How many levels to analyze (default 20)
     * @param {number} opts.imbalanceThreshold - Imbalance ratio to trigger signal (default 1.5)
     * @param {number} opts.wallMultiplier     - Qty must be N× average to be a "wall" (default 5)
     * @param {number} opts.vwapPeriod         - VWAP calculation lookback (default 50)
     */
    constructor(opts = {}) {
        super();
        this.depthLevels = opts.depthLevels ?? 20;
        this.imbalanceThreshold = opts.imbalanceThreshold ?? 1.5;
        this.wallMultiplier = opts.wallMultiplier ?? 5;
        this.vwapPeriod = opts.vwapPeriod ?? 50;

        /** @type {Map<string, { trades: Array<{price: number, volume: number}> }>} */
        this._vwapData = new Map();

        /** @type {Map<string, OrderBookSignal>} */
        this._lastSignals = new Map();
    }

    /**
     * Analyze a depth snapshot and return signals.
     * @param {string}        symbol
     * @param {DepthSnapshot} depth
     * @param {number}        currentPrice
     * @returns {OrderBookSignal}
     */
    analyze(symbol, depth, currentPrice) {
        const bids = (depth.bids || []).slice(0, this.depthLevels);
        const asks = (depth.asks || []).slice(0, this.depthLevels);

        // 1. Bid/Ask depth in USD
        let bidDepthUSD = 0, askDepthUSD = 0;
        const bidQtys = [], askQtys = [];

        for (const [price, qty] of bids) {
            const p = parseFloat(price), q = parseFloat(qty);
            bidDepthUSD += p * q;
            bidQtys.push({ price: p, qty: q, notional: p * q });
        }
        for (const [price, qty] of asks) {
            const p = parseFloat(price), q = parseFloat(qty);
            askDepthUSD += p * q;
            askQtys.push({ price: p, qty: q, notional: p * q });
        }

        // 2. Imbalance ratio
        const bidAskImbalance = askDepthUSD > 0 ? bidDepthUSD / askDepthUSD : 1;

        // 3. Spread
        const bestBid = bids.length > 0 ? parseFloat(bids[0][0]) : currentPrice;
        const bestAsk = asks.length > 0 ? parseFloat(asks[0][0]) : currentPrice;
        const mid = (bestBid + bestAsk) / 2;
        const spreadBps = mid > 0 ? ((bestAsk - bestBid) / mid) * 10000 : 0;

        // 4. Wall detection
        const avgBidQty = bidQtys.length > 0
            ? bidQtys.reduce((s, b) => s + b.qty, 0) / bidQtys.length : 0;
        const avgAskQty = askQtys.length > 0
            ? askQtys.reduce((s, a) => s + a.qty, 0) / askQtys.length : 0;

        const bidWalls = bidQtys.filter(b => b.qty >= avgBidQty * this.wallMultiplier)
            .map(b => ({ price: b.price, qty: b.qty, notional: b.notional }));
        const askWalls = askQtys.filter(a => a.qty >= avgAskQty * this.wallMultiplier)
            .map(a => ({ price: a.price, qty: a.qty, notional: a.notional }));

        // 5. VWAP deviation
        const vwapDeviation = this._calcVWAPDeviation(symbol, currentPrice);

        // 6. Determine bias
        let bias = 'NEUTRAL';
        if (bidAskImbalance >= this.imbalanceThreshold) {
            bias = 'BULLISH';
        } else if (bidAskImbalance <= 1 / this.imbalanceThreshold) {
            bias = 'BEARISH';
        }

        // Strengthen bias with VWAP
        if (vwapDeviation < -20 && bias !== 'BEARISH') bias = 'BULLISH';  // below VWAP = potential buy
        if (vwapDeviation > 20 && bias !== 'BULLISH') bias = 'BEARISH';    // above VWAP = potential sell

        const signal = {
            bidAskImbalance: parseFloat(bidAskImbalance.toFixed(3)),
            spreadBps: parseFloat(spreadBps.toFixed(1)),
            bidDepthUSD: parseFloat(bidDepthUSD.toFixed(0)),
            askDepthUSD: parseFloat(askDepthUSD.toFixed(0)),
            vwapDeviation: parseFloat(vwapDeviation.toFixed(1)),
            bidWalls, askWalls, bias,
        };

        this._lastSignals.set(symbol, signal);
        return signal;
    }

    /**
     * Feed a trade for VWAP calculation.
     * @param {string} symbol
     * @param {number} price
     * @param {number} volume
     */
    feedTrade(symbol, price, volume) {
        if (!this._vwapData.has(symbol)) {
            this._vwapData.set(symbol, { trades: [] });
        }
        const data = this._vwapData.get(symbol);
        data.trades.push({ price, volume });
        if (data.trades.length > this.vwapPeriod * 10) {
            data.trades = data.trades.slice(-this.vwapPeriod);
        }
    }

    /**
     * Calculate VWAP deviation in basis points.
     */
    _calcVWAPDeviation(symbol, currentPrice) {
        const data = this._vwapData.get(symbol);
        if (!data || data.trades.length < 5) return 0;

        const recent = data.trades.slice(-this.vwapPeriod);
        const totalVolume = recent.reduce((s, t) => s + t.volume, 0);
        if (totalVolume === 0) return 0;

        const vwap = recent.reduce((s, t) => s + t.price * t.volume, 0) / totalVolume;
        return vwap > 0 ? ((currentPrice - vwap) / vwap) * 10000 : 0;
    }

    /**
     * Get last signal for a symbol.
     */
    getSignal(symbol) {
        return this._lastSignals.get(symbol) ?? null;
    }

    /**
     * Confirm an entry signal with order book data.
     * @param {string} symbol
     * @param {string} signalType - 'LONG_ENTRY' | 'SHORT_ENTRY'
     * @returns {{ confirmed: boolean, reason: string, boost: number }}
     */
    confirmSignal(symbol, signalType) {
        const signal = this._lastSignals.get(symbol);
        if (!signal) return { confirmed: true, reason: 'No orderbook data', boost: 1.0 };

        const isLong = signalType.includes('LONG');

        if (isLong && signal.bias === 'BULLISH') {
            return { confirmed: true, reason: `Orderbook confirms LONG (imbalance=${signal.bidAskImbalance})`, boost: 1.2 };
        }
        if (!isLong && signal.bias === 'BEARISH') {
            return { confirmed: true, reason: `Orderbook confirms SHORT (imbalance=${signal.bidAskImbalance})`, boost: 1.2 };
        }
        if (isLong && signal.bias === 'BEARISH') {
            return { confirmed: false, reason: `Orderbook opposes LONG (sell pressure, imbalance=${signal.bidAskImbalance})`, boost: 0.5 };
        }
        if (!isLong && signal.bias === 'BULLISH') {
            return { confirmed: false, reason: `Orderbook opposes SHORT (buy pressure, imbalance=${signal.bidAskImbalance})`, boost: 0.5 };
        }

        return { confirmed: true, reason: 'Orderbook neutral', boost: 1.0 };
    }
}
