// ============================================================
// mean-reversion.mjs — Mean-Reversion Strategy
// Identifies overbought/oversold conditions using Bollinger
// Bands and RSI, trading reversals back to the mean.
// ============================================================

import { BaseStrategy } from '../../src/strategy-base.mjs';
import { SignalType } from '../../src/constants.mjs';

/**
 * Calculates Simple Moving Average.
 * @param {number[]} values
 * @param {number}   period
 * @returns {number}
 */
function calcSMA(values, period) {
    if (values.length < period) return values.reduce((a, b) => a + b, 0) / values.length;
    const slice = values.slice(-period);
    return slice.reduce((a, b) => a + b, 0) / period;
}

/**
 * Calculates Standard Deviation.
 * @param {number[]} values
 * @param {number}   mean
 * @returns {number}
 */
function calcStdDev(values, mean) {
    const variance = values.reduce((sum, v) => sum + (v - mean) ** 2, 0) / values.length;
    return Math.sqrt(variance);
}

/**
 * Calculates RSI.
 * @param {number[]} closes
 * @param {number}   period
 * @returns {number}
 */
function calcRSI(closes, period = 14) {
    if (closes.length < period + 1) return 50;
    let gains = 0, losses = 0;
    for (let i = closes.length - period; i < closes.length; i++) {
        const diff = closes[i] - closes[i - 1];
        if (diff > 0) gains += diff; else losses += Math.abs(diff);
    }
    const avgGain = gains / period;
    const avgLoss = losses / period;
    if (avgLoss === 0) return 100;
    return 100 - 100 / (1 + avgGain / avgLoss);
}

export class MeanReversionStrategy extends BaseStrategy {
    /**
     * @param {object} opts
     * @param {string[]} opts.symbols
     * @param {number}   opts.bbPeriod        - Bollinger Band period (default 20)
     * @param {number}   opts.bbStdDev        - Std dev multiplier (default 2)
     * @param {number}   opts.rsiPeriod       - RSI period (default 14)
     * @param {number}   opts.rsiOversold     - RSI oversold threshold (default 30)
     * @param {number}   opts.rsiOverbought   - RSI overbought threshold (default 70)
     */
    constructor(opts) {
        super({ name: 'mean-reversion', symbols: opts.symbols });
        this.bbPeriod = opts.bbPeriod ?? 20;
        this.bbStdDev = opts.bbStdDev ?? 2;
        this.rsiPeriod = opts.rsiPeriod ?? 14;
        this.rsiOversold = opts.rsiOversold ?? 30;
        this.rsiOverbought = opts.rsiOverbought ?? 70;
    }

    /**
     * Evaluate mean-reversion conditions.
     * Entry: Price touches lower Bollinger Band + RSI oversold → LONG
     *        Price touches upper Bollinger Band + RSI overbought → SHORT
     * Exit:  Price returns to SMA (middle band)
     * @param {string} symbol
     * @param {import('../../src/types.mjs').Candle[]} candles
     */
    evaluate(symbol, candles) {
        if (candles.length < this.bbPeriod + 1) return;

        const closes = candles.map(c => c.close);
        const latest = candles[candles.length - 1];

        // Bollinger Bands
        const sma = calcSMA(closes, this.bbPeriod);
        const stdDev = calcStdDev(closes.slice(-this.bbPeriod), sma);
        const upperBand = sma + this.bbStdDev * stdDev;
        const lowerBand = sma - this.bbStdDev * stdDev;

        // RSI
        const rsi = calcRSI(closes, this.rsiPeriod);

        // --- LONG: price at/below lower band + RSI oversold ---
        if (latest.close <= lowerBand && rsi <= this.rsiOversold) {
            const stopLoss = latest.low - (sma - lowerBand) * 0.5;
            this.emitSignal({
                type: SignalType.LONG_ENTRY,
                symbol,
                price: latest.close,
                stopLoss,
                confidence: Math.min((this.rsiOversold - rsi) / this.rsiOversold + 0.3, 1),
                volume: latest.volume,
                avgVolume: 0,
                rsi,
                timestamp: Date.now(),
            });
        }

        // --- SHORT: price at/above upper band + RSI overbought ---
        if (latest.close >= upperBand && rsi >= this.rsiOverbought) {
            const stopLoss = latest.high + (upperBand - sma) * 0.5;
            this.emitSignal({
                type: SignalType.SHORT_ENTRY,
                symbol,
                price: latest.close,
                stopLoss,
                confidence: Math.min((rsi - this.rsiOverbought) / (100 - this.rsiOverbought) + 0.3, 1),
                volume: latest.volume,
                avgVolume: 0,
                rsi,
                timestamp: Date.now(),
            });
        }

        // --- EXIT: price returns to SMA ---
        const prevClose = closes[closes.length - 2];
        if (prevClose < sma && latest.close >= sma) {
            this.emitSignal({
                type: SignalType.LONG_EXIT,
                symbol,
                price: latest.close,
                stopLoss: 0,
                confidence: 0.7,
                volume: latest.volume,
                avgVolume: 0,
                rsi,
                timestamp: Date.now(),
            });
        }
        if (prevClose > sma && latest.close <= sma) {
            this.emitSignal({
                type: SignalType.SHORT_EXIT,
                symbol,
                price: latest.close,
                stopLoss: 0,
                confidence: 0.7,
                volume: latest.volume,
                avgVolume: 0,
                rsi,
                timestamp: Date.now(),
            });
        }
    }
}
