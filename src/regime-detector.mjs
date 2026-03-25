// ============================================================
// regime-detector.mjs — Market Regime Detection
// Classifies current market conditions as TRENDING, RANGING,
// or VOLATILE. Auto-switches strategy weights based on regime.
//
// Uses:
//   - ADX (Average Directional Index) for trend strength
//   - Bollinger Band Width for volatility
//   - Choppiness Index for sideways detection
// ============================================================

import logger from './logger.mjs';

/**
 * @typedef {'TRENDING_UP' | 'TRENDING_DOWN' | 'RANGING' | 'VOLATILE' | 'UNKNOWN'} MarketRegime
 */

/**
 * Calculate ADX (Average Directional Index) — measures trend strength.
 * ADX > 25 = trending; ADX < 20 = ranging.
 * @param {Array<{high: number, low: number, close: number}>} candles
 * @param {number} period
 * @returns {{ adx: number, plusDI: number, minusDI: number }}
 */
export function calcADX(candles, period = 14) {
    if (candles.length < period + 1) return { adx: 0, plusDI: 0, minusDI: 0 };

    const trueRanges = [];
    const plusDMs = [];
    const minusDMs = [];

    for (let i = 1; i < candles.length; i++) {
        const high = candles[i].high;
        const low = candles[i].low;
        const prevHigh = candles[i - 1].high;
        const prevLow = candles[i - 1].low;
        const prevClose = candles[i - 1].close;

        // True Range
        const tr = Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose));
        trueRanges.push(tr);

        // Directional Movement
        const upMove = high - prevHigh;
        const downMove = prevLow - low;
        plusDMs.push(upMove > downMove && upMove > 0 ? upMove : 0);
        minusDMs.push(downMove > upMove && downMove > 0 ? downMove : 0);
    }

    // Wilder's smoothing
    let smoothTR = trueRanges.slice(0, period).reduce((a, b) => a + b, 0);
    let smoothPlusDM = plusDMs.slice(0, period).reduce((a, b) => a + b, 0);
    let smoothMinusDM = minusDMs.slice(0, period).reduce((a, b) => a + b, 0);

    const dxValues = [];

    for (let i = period; i < trueRanges.length; i++) {
        smoothTR = smoothTR - smoothTR / period + trueRanges[i];
        smoothPlusDM = smoothPlusDM - smoothPlusDM / period + plusDMs[i];
        smoothMinusDM = smoothMinusDM - smoothMinusDM / period + minusDMs[i];

        const plusDI = smoothTR > 0 ? (smoothPlusDM / smoothTR) * 100 : 0;
        const minusDI = smoothTR > 0 ? (smoothMinusDM / smoothTR) * 100 : 0;
        const diSum = plusDI + minusDI;
        const dx = diSum > 0 ? (Math.abs(plusDI - minusDI) / diSum) * 100 : 0;
        dxValues.push({ dx, plusDI, minusDI });
    }

    if (dxValues.length < period) return { adx: 0, plusDI: 0, minusDI: 0 };

    // Smooth ADX
    let adx = dxValues.slice(0, period).reduce((s, d) => s + d.dx, 0) / period;
    for (let i = period; i < dxValues.length; i++) {
        adx = (adx * (period - 1) + dxValues[i].dx) / period;
    }

    const last = dxValues[dxValues.length - 1];
    return { adx, plusDI: last.plusDI, minusDI: last.minusDI };
}

/**
 * Calculate Bollinger Band Width — measures volatility.
 * @param {number[]} closes
 * @param {number}   period
 * @param {number}   stdDevMult
 * @returns {{ bbWidth: number, percentile: number }}
 */
export function calcBBWidth(closes, period = 20, stdDevMult = 2) {
    if (closes.length < period) return { bbWidth: 0, percentile: 0 };

    const recent = closes.slice(-period);
    const sma = recent.reduce((a, b) => a + b, 0) / period;
    const stdDev = Math.sqrt(recent.reduce((s, v) => s + (v - sma) ** 2, 0) / period);
    const bbWidth = sma > 0 ? (stdDevMult * 2 * stdDev) / sma * 100 : 0;

    // Calculate percentile vs historical BB widths
    const allWidths = [];
    for (let i = period; i <= closes.length; i++) {
        const slice = closes.slice(i - period, i);
        const m = slice.reduce((a, b) => a + b, 0) / period;
        const sd = Math.sqrt(slice.reduce((s, v) => s + (v - m) ** 2, 0) / period);
        allWidths.push(m > 0 ? (stdDevMult * 2 * sd) / m * 100 : 0);
    }

    allWidths.sort((a, b) => a - b);
    const rank = allWidths.findIndex(w => w >= bbWidth);
    const percentile = allWidths.length > 0 ? (rank / allWidths.length) * 100 : 50;

    return { bbWidth, percentile };
}

/**
 * Calculate Choppiness Index — measures how "choppy" (range-bound) the market is.
 * High (>61.8) = choppy/ranging; Low (<38.2) = trending.
 * @param {Array<{high: number, low: number, close: number}>} candles
 * @param {number} period
 * @returns {number}
 */
export function calcChoppiness(candles, period = 14) {
    if (candles.length < period + 1) return 50;

    const slice = candles.slice(-period - 1);
    let atrSum = 0;
    let highestHigh = -Infinity;
    let lowestLow = Infinity;

    for (let i = 1; i < slice.length; i++) {
        const tr = Math.max(
            slice[i].high - slice[i].low,
            Math.abs(slice[i].high - slice[i - 1].close),
            Math.abs(slice[i].low - slice[i - 1].close),
        );
        atrSum += tr;
        highestHigh = Math.max(highestHigh, slice[i].high);
        lowestLow = Math.min(lowestLow, slice[i].low);
    }

    const range = highestHigh - lowestLow;
    if (range <= 0 || atrSum <= 0) return 50;

    return (Math.log10(atrSum / range) / Math.log10(period)) * 100;
}

/**
 * Market Regime Detector.
 */
export class RegimeDetector {
    /**
     * @param {object} opts
     * @param {number} opts.adxPeriod          - ADX period (default 14)
     * @param {number} opts.adxTrendThreshold  - ADX above this = trending (default 25)
     * @param {number} opts.adxRangeThreshold  - ADX below this = ranging (default 20)
     * @param {number} opts.bbPeriod           - BB width period (default 20)
     * @param {number} opts.volatilePercentile - BB width above this = volatile (default 80)
     * @param {number} opts.chopPeriod         - Choppiness period (default 14)
     */
    constructor(opts = {}) {
        this.adxPeriod = opts.adxPeriod ?? 14;
        this.adxTrendThreshold = opts.adxTrendThreshold ?? 25;
        this.adxRangeThreshold = opts.adxRangeThreshold ?? 20;
        this.bbPeriod = opts.bbPeriod ?? 20;
        this.volatilePercentile = opts.volatilePercentile ?? 80;
        this.chopPeriod = opts.chopPeriod ?? 14;

        /** @type {Map<string, { regime: MarketRegime, adx: number, bbWidth: number, chop: number, timestamp: number }>} */
        this._regimes = new Map();
    }

    /**
     * Detect the current market regime for a symbol.
     * @param {string} symbol
     * @param {Array<{high: number, low: number, close: number}>} candles
     * @returns {{ regime: MarketRegime, adx: number, plusDI: number, minusDI: number, bbWidth: number, bbPercentile: number, choppiness: number, strategyWeights: object }}
     */
    detect(symbol, candles) {
        const { adx, plusDI, minusDI } = calcADX(candles, this.adxPeriod);
        const closes = candles.map(c => c.close);
        const { bbWidth, percentile: bbPercentile } = calcBBWidth(closes, this.bbPeriod);
        const choppiness = calcChoppiness(candles, this.chopPeriod);

        let regime = 'UNKNOWN';

        // Decision tree:
        // 1. High volatility (BB width > 80th percentile) → VOLATILE
        // 2. Strong trend (ADX > 25, choppiness < 38.2) → TRENDING_UP or TRENDING_DOWN
        // 3. Weak trend (ADX < 20, choppiness > 61.8) → RANGING
        // 4. In between → use ADX primarily

        if (bbPercentile > this.volatilePercentile && adx > 30) {
            regime = plusDI > minusDI ? 'TRENDING_UP' : 'TRENDING_DOWN';
        } else if (bbPercentile > this.volatilePercentile) {
            regime = 'VOLATILE';
        } else if (adx >= this.adxTrendThreshold && choppiness < 45) {
            regime = plusDI > minusDI ? 'TRENDING_UP' : 'TRENDING_DOWN';
        } else if (adx <= this.adxRangeThreshold || choppiness > 55) {
            regime = 'RANGING';
        } else {
            // Transitional — lean toward recent direction
            regime = plusDI > minusDI ? 'TRENDING_UP' : 'TRENDING_DOWN';
        }

        // Strategy weights based on regime
        const strategyWeights = this._getStrategyWeights(regime);

        const result = {
            regime, adx, plusDI, minusDI,
            bbWidth, bbPercentile, choppiness,
            strategyWeights,
        };

        this._regimes.set(symbol, { ...result, timestamp: Date.now() });

        return result;
    }

    /**
     * Get the last detected regime for a symbol.
     * @param {string} symbol
     * @returns {MarketRegime}
     */
    getRegime(symbol) {
        return this._regimes.get(symbol)?.regime ?? 'UNKNOWN';
    }

    /**
     * Get recommended strategy weights based on regime.
     * @param {MarketRegime} regime
     * @returns {{ breakout: number, meanReversion: number, grid: number }}
     */
    _getStrategyWeights(regime) {
        switch (regime) {
            case 'TRENDING_UP':
            case 'TRENDING_DOWN':
                return { breakout: 1.0, meanReversion: 0.0, grid: 0.0 };
            case 'RANGING':
                return { breakout: 0.0, meanReversion: 0.7, grid: 0.3 };
            case 'VOLATILE':
                return { breakout: 0.3, meanReversion: 0.0, grid: 0.7 };
            default:
                return { breakout: 0.5, meanReversion: 0.3, grid: 0.2 };
        }
    }

    /**
     * Check if a signal is appropriate for the current regime.
     * @param {string} symbol
     * @param {string} signalType
     * @param {string} strategyName
     * @returns {{ allowed: boolean, reason: string }}
     */
    checkSignal(symbol, signalType, strategyName) {
        const regimeData = this._regimes.get(symbol);
        if (!regimeData) return { allowed: true, reason: 'No regime data yet' };

        const weights = regimeData.strategyWeights;
        const weight = weights[strategyName] ?? 0.5;

        if (weight === 0) {
            return {
                allowed: false,
                reason: `${strategyName} disabled in ${regimeData.regime} regime (ADX=${regimeData.adx.toFixed(1)})`,
            };
        }

        return {
            allowed: true,
            reason: `${strategyName} weight=${weight} in ${regimeData.regime} regime`,
        };
    }
}
