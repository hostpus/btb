// ============================================================
// scanner.mjs — Signal Scanner Skill runtime
// Connects to Binance kline WebSocket, detects volume-confirmed
// momentum breakouts, and emits Signal objects.
// ============================================================

import { EventEmitter } from 'events';
import WebSocket from 'ws';
import { BINANCE_WS_BASE, SignalType } from '../../../src/constants.mjs';
import logger from '../../../src/logger.mjs';

/**
 * Calculates RSI (Relative Strength Index) from an array of closing prices.
 * @param {number[]} closes - Array of closing prices (oldest first)
 * @param {number}   period - RSI period (default 14)
 * @returns {number} RSI value 0–100
 */
function calcRSI(closes, period = 14) {
    if (closes.length < period + 1) return 50; // not enough data

    let gains = 0;
    let losses = 0;

    for (let i = closes.length - period; i < closes.length; i++) {
        const diff = closes[i] - closes[i - 1];
        if (diff > 0) gains += diff;
        else losses += Math.abs(diff);
    }

    const avgGain = gains / period;
    const avgLoss = losses / period;

    if (avgLoss === 0) return 100;
    const rs = avgGain / avgLoss;
    return 100 - 100 / (1 + rs);
}

function calcEMA(values, period) {
    if (!values.length) return 0;
    const k = 2 / (period + 1);
    let ema = values[0];
    for (let i = 1; i < values.length; i++) {
        ema = values[i] * k + ema * (1 - k);
    }
    return ema;
}

function classifyDowStructure(closes) {
    if (closes.length < 8) return 'SIDEWAYS';
    const recent = closes.slice(-8);
    let up = 0;
    let down = 0;
    for (let i = 1; i < recent.length; i++) {
        if (recent[i] > recent[i - 1]) up++;
        if (recent[i] < recent[i - 1]) down++;
    }
    if (up >= 6) return 'UPTREND';
    if (down >= 6) return 'DOWNTREND';
    return 'SIDEWAYS';
}

function isDoji(c) {
    const r = Math.max(1e-9, c.high - c.low);
    const b = Math.abs(c.close - c.open);
    return b / r <= 0.12;
}

function isHammer(c) {
    const r = Math.max(1e-9, c.high - c.low);
    const b = Math.abs(c.close - c.open);
    const lower = Math.min(c.open, c.close) - c.low;
    const upper = c.high - Math.max(c.open, c.close);
    return b / r <= 0.35 && lower / r >= 0.45 && upper / r <= 0.2;
}

function isShootingStar(c) {
    const r = Math.max(1e-9, c.high - c.low);
    const b = Math.abs(c.close - c.open);
    const upper = c.high - Math.max(c.open, c.close);
    const lower = Math.min(c.open, c.close) - c.low;
    return b / r <= 0.35 && upper / r >= 0.45 && lower / r <= 0.2;
}

function isBullishEngulfing(prev, cur) {
    return prev.close < prev.open && cur.close > cur.open && cur.open <= prev.close && cur.close >= prev.open;
}

function isBearishEngulfing(prev, cur) {
    return prev.close > prev.open && cur.close < cur.open && cur.open >= prev.close && cur.close <= prev.open;
}

function bullishPatternConfirm(prev, cur) {
    return isHammer(cur) || isDoji(cur) || isBullishEngulfing(prev, cur);
}

function bearishPatternConfirm(prev, cur) {
    return isShootingStar(cur) || isDoji(cur) || isBearishEngulfing(prev, cur);
}

export class SignalScanner extends EventEmitter {
    /**
     * @param {object} opts
     * @param {string[]} opts.symbols
     * @param {string}   opts.interval
     * @param {number}   opts.lookback
     * @param {number}   opts.volumeMultiplier
     * @param {number}   opts.rsiOverbought
     * @param {number}   opts.rsiOversold
     * @param {string}   [opts.strategyMode]
     * @param {number}   [opts.scalpEmaFast]
     * @param {number}   [opts.scalpEmaSlow]
     * @param {number}   [opts.scalpMinVolMult]
     * @param {number}   [opts.scalpRsiLongMin]
     * @param {number}   [opts.scalpRsiShortMax]
     */
    constructor(opts) {
        super();
        this.symbols = opts.symbols;
        this.interval = opts.interval;
        this.lookback = opts.lookback;
        this.volumeMultiplier = opts.volumeMultiplier;
        this.rsiOverbought = opts.rsiOverbought;
        this.rsiOversold = opts.rsiOversold;
        this.strategyMode = opts.strategyMode ?? 'breakout';
        this.scalpEmaFast = opts.scalpEmaFast ?? 9;
        this.scalpEmaSlow = opts.scalpEmaSlow ?? 21;
        this.scalpMinVolMult = opts.scalpMinVolMult ?? 1.1;
        this.scalpRsiLongMin = opts.scalpRsiLongMin ?? 52;
        this.scalpRsiShortMax = opts.scalpRsiShortMax ?? 48;

        /** @type {Map<string, import('../../../src/types.mjs').Candle[]>} */
        this.candles = new Map();
        /** @type {Map<string, WebSocket>} */
        this._wsBySymbol = new Map();
        /** @type {Map<string, NodeJS.Timeout>} */
        this._pingIntervals = new Map();
        this._running = false;
        this._reconnectCounts = new Map();
    }

    /** Start WebSocket streams for all symbols. */
    start() {
        this._running = true;
        for (const symbol of this.symbols) {
            this.candles.set(symbol, []);
            this._connectWS(symbol);
        }
        logger.info({ symbols: this.symbols, interval: this.interval }, 'Signal scanner started');
    }

    /** Tear down all WebSocket connections and keepalive timers. */
    stop() {
        this._running = false;
        for (const [symbol, ws] of this._wsBySymbol) {
            ws.close();
        }
        this._wsBySymbol.clear();
        for (const [symbol, interval] of this._pingIntervals) {
            clearInterval(interval);
        }
        this._pingIntervals.clear();
        logger.info('Signal scanner stopped');
    }

    /**
     * Connect to Binance kline WS for a single symbol.
     * @param {string} symbol
     */
    _connectWS(symbol) {
        // Clean up previous connection if any
        const oldWs = this._wsBySymbol.get(symbol);
        if (oldWs) {
            try { oldWs.close(); } catch { } // eslint-disable-line no-empty
        }
        const oldPing = this._pingIntervals.get(symbol);
        if (oldPing) clearInterval(oldPing);

        const stream = `${symbol.toLowerCase()}@kline_${this.interval}`;
        const url = `${BINANCE_WS_BASE}/${stream}`;
        const reconnects = this._reconnectCounts.get(symbol) ?? 0;

        const ws = new WebSocket(url);
        this._wsBySymbol.set(symbol, ws);

        ws.on('open', () => {
            this._reconnectCounts.set(symbol, 0);
            logger.info({ symbol, stream, reconnects }, 'WebSocket connected');

            // --- Keepalive: send ping every 3 minutes ---
            // Binance drops idle connections after 24h;
            // ws library handles pong frames automatically.
            const pingInterval = setInterval(() => {
                if (ws.readyState === WebSocket.OPEN) {
                    ws.ping();
                }
            }, 3 * 60 * 1000); // 3 minutes
            this._pingIntervals.set(symbol, pingInterval);
        });

        ws.on('pong', () => {
            logger.debug({ symbol }, 'WS pong received');
        });

        ws.on('message', (raw) => {
            try {
                const msg = JSON.parse(raw.toString());
                this._handleKline(symbol, msg.k);
            } catch (err) {
                logger.error({ err, symbol }, 'Failed to parse WS message');
            }
        });

        ws.on('close', (code, reason) => {
            // Clear keepalive for this socket
            const pi = this._pingIntervals.get(symbol);
            if (pi) { clearInterval(pi); this._pingIntervals.delete(symbol); }
            this._wsBySymbol.delete(symbol);

            logger.warn({ symbol, code, reason: reason?.toString() }, 'WebSocket closed');

            // Exponential backoff reconnect (max 60s)
            if (this._running) {
                const count = (this._reconnectCounts.get(symbol) ?? 0) + 1;
                this._reconnectCounts.set(symbol, count);
                const delay = Math.min(5000 * Math.pow(1.5, count - 1), 60000);
                logger.info({ symbol, reconnectIn: delay, attempt: count }, 'Scheduling reconnect');
                setTimeout(() => this._connectWS(symbol), delay);
            }
        });

        ws.on('error', (err) => {
            logger.error({ err, symbol }, 'WebSocket error');
        });
    }

    /**
     * Process an incoming kline event.
     * @param {string} symbol
     * @param {object} k - Binance kline object
     */
    _handleKline(symbol, k) {
        if (!k || !k.x) return; // only process closed candles

        /** @type {import('../../../src/types.mjs').Candle} */
        const candle = {
            openTime: k.t,
            open: parseFloat(k.o),
            high: parseFloat(k.h),
            low: parseFloat(k.l),
            close: parseFloat(k.c),
            volume: parseFloat(k.v),
            closeTime: k.T,
            isFinal: k.x,
        };

        const history = this.candles.get(symbol);
        history.push(candle);

        // Trim to lookback + buffer
        if (history.length > this.lookback + 10) {
            history.splice(0, history.length - this.lookback - 5);
        }

        if (history.length < this.lookback) return; // not enough data yet

        this._evaluate(symbol, history);
    }

    /**
     * Evaluate breakout conditions on the latest candle window.
     * @param {string} symbol
     * @param {import('../../../src/types.mjs').Candle[]} history
     */
    _evaluate(symbol, history) {
        const window = history.slice(-this.lookback);
        const latest = window[window.length - 1];
        const closes = window.map((c) => c.close);
        const highs = window.map((c) => c.high);
        const lows = window.map((c) => c.low);
        const volumes = window.map((c) => c.volume);

        // Rolling stats
        const periodHigh = Math.max(...highs.slice(0, -1));
        const periodLow = Math.min(...lows.slice(0, -1));
        const avgVolume = volumes.slice(0, -1).reduce((a, b) => a + b, 0) / (volumes.length - 1);
        const rsi = calcRSI(closes);

        // =====================================================
        // MODE A: 1-minute EMA scalping profile
        // =====================================================
        if (this.strategyMode === 'scalp_1m') {
            const fastNow = calcEMA(closes, this.scalpEmaFast);
            const slowNow = calcEMA(closes, this.scalpEmaSlow);
            const fastPrev = calcEMA(closes.slice(0, -1), this.scalpEmaFast);
            const slowPrev = calcEMA(closes.slice(0, -1), this.scalpEmaSlow);

            const structure = classifyDowStructure(closes);
            if (structure === 'SIDEWAYS') {
                // Hard block in ranging phase for this strategy profile
                return;
            }
            const volumeConfirmed = latest.volume >= avgVolume * this.scalpMinVolMult;
            const longCross = fastPrev <= slowPrev && fastNow > slowNow;
            const shortCross = fastPrev >= slowPrev && fastNow < slowNow;

            const prev = window[window.length - 2];
            const patternLong = bullishPatternConfirm(prev, latest);
            const patternShort = bearishPatternConfirm(prev, latest);

            // Charles Dow + Wyckoff-ish context: retrace to prior level then confirm with candle
            const recentHigh = Math.max(...highs.slice(-8, -1));
            const recentLow = Math.min(...lows.slice(-8, -1));
            const nearRetestLong = latest.low <= recentHigh * 1.002;  // retest old resistance as support
            const nearRetestShort = latest.high >= recentLow * 0.998; // retest old support as resistance

            const swingLow = Math.min(...lows.slice(-6));
            const swingHigh = Math.max(...highs.slice(-6));
            const stopLong = Math.min(latest.close * 0.9975, swingLow * 0.999);
            const stopShort = Math.max(latest.close * 1.0025, swingHigh * 1.001);

            if (structure === 'UPTREND' && longCross && volumeConfirmed && nearRetestLong && patternLong && rsi >= this.scalpRsiLongMin && rsi < this.rsiOverbought) {
                const signal = {
                    type: SignalType.LONG_ENTRY,
                    symbol,
                    price: latest.close,
                    stopLoss: stopLong,
                    confidence: Math.min(0.58 + ((fastNow - slowNow) / Math.max(1e-9, latest.close)) * 420 + (latest.volume / Math.max(1e-9, avgVolume) - 1) * 0.2, 1),
                    volume: latest.volume,
                    avgVolume,
                    rsi,
                    timestamp: Date.now(),
                };
                logger.info({ signal, mode: this.strategyMode, structure, pattern: 'munisaha_bullish' }, '⚡ 1m scalp LONG signal');
                this.emit('signal', signal);
            }

            if (structure === 'DOWNTREND' && shortCross && volumeConfirmed && nearRetestShort && patternShort && rsi <= this.scalpRsiShortMax && rsi > this.rsiOversold) {
                const signal = {
                    type: SignalType.SHORT_ENTRY,
                    symbol,
                    price: latest.close,
                    stopLoss: stopShort,
                    confidence: Math.min(0.58 + ((slowNow - fastNow) / Math.max(1e-9, latest.close)) * 420 + (latest.volume / Math.max(1e-9, avgVolume) - 1) * 0.2, 1),
                    volume: latest.volume,
                    avgVolume,
                    rsi,
                    timestamp: Date.now(),
                };
                logger.info({ signal, mode: this.strategyMode, structure, pattern: 'munisaha_bearish' }, '⚡ 1m scalp SHORT signal');
                this.emit('signal', signal);
            }

            // Scalping exits: trend flips, RSI extremes, or structure transitions
            if (fastNow < slowNow || rsi >= this.rsiOverbought || structure === 'DOWNTREND') {
                const signal = {
                    type: SignalType.LONG_EXIT,
                    symbol,
                    price: latest.close,
                    stopLoss: 0,
                    confidence: 0.72,
                    volume: latest.volume,
                    avgVolume,
                    rsi,
                    timestamp: Date.now(),
                };
                this.emit('signal', signal);
            }

            if (fastNow > slowNow || rsi <= this.rsiOversold || structure === 'UPTREND') {
                const signal = {
                    type: SignalType.SHORT_EXIT,
                    symbol,
                    price: latest.close,
                    stopLoss: 0,
                    confidence: 0.72,
                    volume: latest.volume,
                    avgVolume,
                    rsi,
                    timestamp: Date.now(),
                };
                this.emit('signal', signal);
            }

            return;
        }

        // =====================================================
        // MODE B: existing breakout profile (default)
        // =====================================================
        const volumeConfirmed = latest.volume > avgVolume * this.volumeMultiplier;

        if (latest.close > periodHigh && volumeConfirmed && rsi < this.rsiOverbought) {
            const stopLoss = periodLow - (periodHigh - periodLow) * 0.02;
            const signal = {
                type: SignalType.LONG_ENTRY,
                symbol,
                price: latest.close,
                stopLoss,
                confidence: Math.min((latest.volume / avgVolume - this.volumeMultiplier) / this.volumeMultiplier + 0.5, 1),
                volume: latest.volume,
                avgVolume,
                rsi,
                timestamp: Date.now(),
            };
            logger.info({ signal }, '🚀 LONG ENTRY signal detected');
            this.emit('signal', signal);
        }

        if (latest.close < periodLow && volumeConfirmed && rsi > this.rsiOversold) {
            const stopLoss = periodHigh + (periodHigh - periodLow) * 0.02;
            const signal = {
                type: SignalType.SHORT_ENTRY,
                symbol,
                price: latest.close,
                stopLoss,
                confidence: Math.min((latest.volume / avgVolume - this.volumeMultiplier) / this.volumeMultiplier + 0.5, 1),
                volume: latest.volume,
                avgVolume,
                rsi,
                timestamp: Date.now(),
            };
            logger.info({ signal }, '📉 SHORT ENTRY signal detected');
            this.emit('signal', signal);
        }

        if (rsi >= this.rsiOverbought) {
            const signal = {
                type: SignalType.LONG_EXIT,
                symbol,
                price: latest.close,
                stopLoss: 0,
                confidence: (rsi - this.rsiOverbought) / (100 - this.rsiOverbought),
                volume: latest.volume,
                avgVolume,
                rsi,
                timestamp: Date.now(),
            };
            logger.info({ signal }, '⚠️ LONG EXIT signal (RSI overbought)');
            this.emit('signal', signal);
        }

        if (rsi <= this.rsiOversold) {
            const signal = {
                type: SignalType.SHORT_EXIT,
                symbol,
                price: latest.close,
                stopLoss: 0,
                confidence: (this.rsiOversold - rsi) / this.rsiOversold,
                volume: latest.volume,
                avgVolume,
                rsi,
                timestamp: Date.now(),
            };
            logger.info({ signal }, '⚠️ SHORT EXIT signal (RSI oversold)');
            this.emit('signal', signal);
        }
    }

    /**
     * Inject a synthetic candle for testing purposes.
     * @param {string} symbol
     * @param {import('../../../src/types.mjs').Candle} candle
     */
    injectCandle(symbol, candle) {
        if (!this.candles.has(symbol)) this.candles.set(symbol, []);
        const history = this.candles.get(symbol);
        history.push(candle);
        if (history.length > this.lookback + 10) {
            history.splice(0, history.length - this.lookback - 5);
        }
        if (history.length >= this.lookback) {
            this._evaluate(symbol, history);
        }
    }
}

// --- CLI standalone mode ---
if (process.argv[1] && process.argv[1].endsWith('scanner.mjs')) {
    const cfg = (await import('../../../src/config.mjs')).default;
    const scanner = new SignalScanner({
        symbols: cfg.symbols,
        interval: cfg.klineInterval,
        lookback: cfg.breakoutLookback,
        volumeMultiplier: cfg.volumeMultiplier,
        rsiOverbought: cfg.rsiOverbought,
        rsiOversold: cfg.rsiOversold,
        strategyMode: cfg.strategyMode,
        scalpEmaFast: cfg.scalpEmaFast,
        scalpEmaSlow: cfg.scalpEmaSlow,
        scalpMinVolMult: cfg.scalpMinVolMult,
        scalpRsiLongMin: cfg.scalpRsiLongMin,
        scalpRsiShortMax: cfg.scalpRsiShortMax,
    });

    scanner.on('signal', (sig) => {
        // Output structured JSON for OpenClaw agent consumption
        process.stdout.write(JSON.stringify(sig) + '\n');
    });

    scanner.start();

    // Graceful shutdown
    process.on('SIGINT', () => { scanner.stop(); process.exit(0); });
    process.on('SIGTERM', () => { scanner.stop(); process.exit(0); });
}
