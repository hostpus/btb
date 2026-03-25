function clamp01(x) {
    if (!Number.isFinite(x)) return 0;
    return Math.max(0, Math.min(1, x));
}

export function scoreIntelligence({ signal, regimeResult, mtfCheck, obConfirm, mlScore, newsRiskScore = 100, patternScore = 50 }) {
    const confidence = clamp01(Number(signal?.confidence ?? 0));
    const volRatio = (signal?.avgVolume && signal.avgVolume > 0)
        ? clamp01((signal.volume / signal.avgVolume) / 2)
        : 0;

    const adx = Number(regimeResult?.adx ?? 0);
    const adxNorm = clamp01(adx / 35);

    const regime = String(regimeResult?.regime || 'UNKNOWN').toUpperCase();
    const regimeNorm = regime === 'TRENDING' ? 1 : regime === 'RANGING' ? 0.5 : 0.35;

    const mtfNorm = mtfCheck?.allowed ? 1 : 0;
    const obNorm = obConfirm?.confirmed ? clamp01(Number(obConfirm?.boost ?? 1) - 0.8) : 0;

    const mlRaw = Number(mlScore?.score ?? 0.5);
    const mlNorm = clamp01(mlRaw);

    const technicalScore = 100 * (0.4 * confidence + 0.2 * mtfNorm + 0.2 * mlNorm + 0.2 * regimeNorm);
    const volatilityScore = 100 * (0.6 * adxNorm + 0.4 * volRatio);
    const liquidityScore = 100 * (0.7 * obNorm + 0.3 * volRatio);

    const totalScore = (
        0.25 * newsRiskScore +
        0.30 * technicalScore +
        0.18 * volatilityScore +
        0.12 * liquidityScore +
        0.15 * patternScore
    );

    return {
        score: Number(totalScore.toFixed(1)),
        components: {
            news: Number(newsRiskScore.toFixed(1)),
            technical: Number(technicalScore.toFixed(1)),
            volatility: Number(volatilityScore.toFixed(1)),
            liquidity: Number(liquidityScore.toFixed(1)),
            pattern: Number(patternScore.toFixed(1)),
        },
        features: {
            confidence: Number(confidence.toFixed(3)),
            volRatio: Number(volRatio.toFixed(3)),
            adx: Number(adxNorm.toFixed(3)),
            regime: Number(regimeNorm.toFixed(3)),
            mtf: Number(mtfNorm.toFixed(3)),
            orderbook: Number(obNorm.toFixed(3)),
            ml: Number(mlNorm.toFixed(3)),
        },
    };
}
