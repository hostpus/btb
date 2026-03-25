function body(c) { return Math.abs(c.close - c.open); }
function range(c) { return Math.max(1e-9, c.high - c.low); }

function bullishEngulfing(prev, cur) {
    const prevBear = prev.close < prev.open;
    const curBull = cur.close > cur.open;
    const engulf = cur.open <= prev.close && cur.close >= prev.open;
    return prevBear && curBull && engulf;
}

function bearishEngulfing(prev, cur) {
    const prevBull = prev.close > prev.open;
    const curBear = cur.close < cur.open;
    const engulf = cur.open >= prev.close && cur.close <= prev.open;
    return prevBull && curBear && engulf;
}

function pinBarBull(c) {
    const b = body(c);
    const r = range(c);
    const lowerWick = Math.min(c.open, c.close) - c.low;
    const upperWick = c.high - Math.max(c.open, c.close);
    return lowerWick / r > 0.5 && upperWick / r < 0.2 && b / r < 0.35;
}

function pinBarBear(c) {
    const b = body(c);
    const r = range(c);
    const upperWick = c.high - Math.max(c.open, c.close);
    const lowerWick = Math.min(c.open, c.close) - c.low;
    return upperWick / r > 0.5 && lowerWick / r < 0.2 && b / r < 0.35;
}

function momentumBias(candles) {
    if (candles.length < 6) return 0;
    const recent = candles.slice(-6).map(c => c.close);
    const delta = recent[recent.length - 1] - recent[0];
    return delta > 0 ? 1 : delta < 0 ? -1 : 0;
}

export function analyzePatterns(signalType, candles = []) {
    if (!Array.isArray(candles) || candles.length < 3) {
        return { score: 50, direction: 'NEUTRAL', matched: [], conflict: false };
    }

    const c1 = candles[candles.length - 2];
    const c2 = candles[candles.length - 1];
    const matched = [];
    let bull = 0;
    let bear = 0;

    if (bullishEngulfing(c1, c2)) { bull += 2; matched.push('bullish_engulfing'); }
    if (bearishEngulfing(c1, c2)) { bear += 2; matched.push('bearish_engulfing'); }
    if (pinBarBull(c2)) { bull += 1.5; matched.push('bull_pinbar'); }
    if (pinBarBear(c2)) { bear += 1.5; matched.push('bear_pinbar'); }

    const mom = momentumBias(candles);
    if (mom > 0) bull += 0.5;
    if (mom < 0) bear += 0.5;

    const net = bull - bear; // + bullish, - bearish
    const direction = net > 0.5 ? 'BULLISH' : net < -0.5 ? 'BEARISH' : 'NEUTRAL';

    // 0..100 where 50 is neutral
    let score = 50 + (net * 15);
    score = Math.max(0, Math.min(100, score));

    const wantsLong = String(signalType || '').includes('LONG_ENTRY');
    const wantsShort = String(signalType || '').includes('SHORT_ENTRY');
    const conflict = (wantsLong && direction === 'BEARISH') || (wantsShort && direction === 'BULLISH');

    return {
        score: Number(score.toFixed(1)),
        direction,
        matched,
        conflict,
    };
}
