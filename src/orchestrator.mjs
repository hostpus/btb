// ============================================================
// orchestrator.mjs — Main entry point (v5)
// Full pipeline with all modules wired:
//   Signal → Session → Regime → MTF → Orderbook → Portfolio
//   → Risk Firewall (Kelly-sized) → ML Filter → Limit Executor
// v5: Phase 7 modules + circuit breaker.
// ============================================================

import cfg from './config.mjs';
import logger from './logger.mjs';
import { RiskDecision, AlertType } from './constants.mjs';
import { stateStore } from './state-store.mjs';
import { fetchExchangeInfo, loadDryRunFilters } from './exchange-info.mjs';
import { TrailingStopManager, calcATR } from './trailing-stop.mjs';
import { MultiTimeframeFilter } from './mtf-filter.mjs';
import { SessionFilter } from './session-filter.mjs';
import { PaperTrader } from './paper-trader.mjs';
import { RateLimiter } from './rate-limiter.mjs';
import { SlippageTracker } from './slippage-tracker.mjs';
import { metrics, startMetricsServer } from './metrics.mjs';
import { PortfolioRiskManager } from './portfolio-risk.mjs';
import { RegimeDetector } from './regime-detector.mjs';
import { KellySizer } from './kelly-sizer.mjs';
import { OrderBookAnalyzer } from './orderbook-signals.mjs';
import { LimitExecutor } from './limit-executor.mjs';
import { MLSignalFilter } from './ml-filter.mjs';
import { CircuitBreaker } from './circuit-breaker.mjs';
import { NewsGate } from './news-gate.mjs';
import { scoreIntelligence } from './intelligence-gate.mjs';
import { SetupLearner } from './setup-learner.mjs';
import { analyzePatterns } from './pattern-engine.mjs';

import { SignalScanner } from '../skills/signal-scanner/scripts/scanner.mjs';
import { RiskFirewall } from '../skills/risk-firewall/scripts/firewall.mjs';
import { OrderExecutor } from '../skills/order-executor/scripts/executor.mjs';
import { NotificationRouter } from '../skills/notification-router/scripts/notifier.mjs';

// ============================================================
// 1. Initialize all modules
// ============================================================

const MODE = cfg.paperTrading ? '📄 PAPER' : cfg.dryRun ? '🧪 DRY-RUN' : '🔴 LIVE';

logger.info('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
logger.info(`  BINANCE TRADING BOT — v5  [${MODE}]`);
logger.info('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
logger.info({ symbols: cfg.symbols, interval: cfg.klineInterval });

if (cfg.paperTrading) {
    logger.warn('📄 PAPER TRADING MODE — tracking virtual P&L against live prices');
} else if (cfg.dryRun) {
    logger.warn('🧪 DRY RUN MODE — no real orders will be placed');
}

// --- Circuit Breaker ---
const circuitBreaker = new CircuitBreaker({
    name: 'binance-api',
    failureThreshold: 5,
    cooldownMs: 60000,
    successThreshold: 2,
});

circuitBreaker.on('open', (data) => {
    logger.error(data, '🔴 Circuit breaker OPEN — pausing all API calls for 60s');
    metrics.circuitBreakerTrips?.inc?.({ name: data.name });
});
circuitBreaker.on('close', () => {
    logger.info('🟢 Circuit breaker CLOSED — API calls resumed');
});

// --- Rate Limiter ---
const rateLimiter = new RateLimiter({
    maxWeight: 1200,
    maxOrders: 10,
    safetyMarginPct: 80,
});

// --- Slippage Tracker ---
const slippageTracker = new SlippageTracker();

// --- Exchange Info ---
try {
    if (cfg.dryRun || cfg.paperTrading) {
        loadDryRunFilters(cfg.symbols);
    } else {
        await circuitBreaker.execute(async () => {
            await rateLimiter.acquire(10);
            await fetchExchangeInfo(cfg.symbols, cfg.binanceApiKey);
        });
    }
} catch (err) {
    logger.error({ err: err.message }, 'Failed to fetch exchange info — using defaults');
    loadDryRunFilters(cfg.symbols);
}

// --- Order Executor ---
const executor = new OrderExecutor({
    apiKey: cfg.binanceApiKey,
    apiSecret: cfg.binanceApiSecret,
    dryRun: cfg.dryRun || cfg.paperTrading,
});

// --- Limit Executor (wraps base executor) ---
const limitExecutor = new LimitExecutor({
    executor,
    aggressiveBps: 3,
    icebergThresholdUSD: 5000,
    icebergMaxChunkUSD: 2000,
    enabled: !cfg.dryRun && !cfg.paperTrading,
    dryRun: cfg.dryRun || cfg.paperTrading,
});

// --- Paper Trader ---
let paperTrader = null;

// --- Fetch initial balance ---
let initialBalance;
try {
    if (cfg.paperTrading) {
        initialBalance = 10000;
        paperTrader = new PaperTrader({ initialBalance });
        logger.info({ balance: initialBalance }, '📄 Paper trading balance initialized');
    } else {
        initialBalance = await circuitBreaker.execute(async () => {
            return executor.getBalance();
        });
        logger.info({ balance: initialBalance }, 'Portfolio balance fetched');
    }
} catch (err) {
    logger.warn({ err: err.message }, 'Failed to fetch balance — using default 10000');
    initialBalance = 10000;
    if (cfg.paperTrading) {
        paperTrader = new PaperTrader({ initialBalance });
    }
}

// --- Restore persisted state ---
const restoredState = stateStore.state;
const today = new Date().toISOString().split('T')[0];

if (restoredState.dayDate === today && restoredState.portfolioBalance > 0) {
    logger.info({
        restoredBalance: restoredState.portfolioBalance,
        dailyPnL: restoredState.dailyPnL,
        killSwitch: restoredState.killSwitch,
        activePositions: Object.keys(restoredState.activePositions).length,
    }, '📂 Restored state from previous session');
    initialBalance = restoredState.portfolioBalance;
} else {
    stateStore.update({
        dayDate: today,
        dailyStartBalance: initialBalance,
        portfolioBalance: initialBalance,
        dailyPnL: 0,
        killSwitch: false,
        tradeLog: [],
        activePositions: {},
    });
}

// --- Risk Firewall ---
const firewall = new RiskFirewall({
    riskPerTradePct: cfg.riskPerTradePct,
    maxDailyDrawdownPct: cfg.maxDailyDrawdownPct,
    portfolioBalance: initialBalance,
});

if (restoredState.killSwitch && restoredState.dayDate === today) {
    logger.warn('🛑 Kill-switch was active from previous session — maintaining halt');
}

// --- Kelly Criterion Sizer ---
const kellySizer = new KellySizer({ fraction: 0.5, minTradesReq: 20, maxRiskPct: 3, minRiskPct: 0.5 });

// --- Notification Router ---
const notifier = new NotificationRouter({
    botToken: cfg.telegramBotToken,
    chatId: cfg.telegramChatId,
    dryRun: cfg.dryRun || cfg.paperTrading,
});

// --- Signal Scanner ---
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

// --- Trailing Stop Manager ---
const trailingStop = new TrailingStopManager({
    atrMultiplier: cfg.atrMultiplier,
    atrPeriod: cfg.atrPeriod,
});

function parseTradingSessions(raw) {
    // Format: Name:HH:MM-HH:MM,Name2:HH:MM-HH:MM
    if (!raw || typeof raw !== 'string') return [];
    return raw.split(',').map(s => s.trim()).filter(Boolean).map((item) => {
        const idx = item.indexOf(':');
        const name = idx > 0 ? item.slice(0, idx) : 'Session';
        const range = idx > 0 ? item.slice(idx + 1) : item;
        const [start, end] = range.split('-');
        const [sh, sm] = (start || '0:0').split(':').map(Number);
        const [eh, em] = (end || '0:0').split(':').map(Number);
        return {
            name,
            startHour: Number.isFinite(sh) ? sh : 0,
            startMin: Number.isFinite(sm) ? sm : 0,
            endHour: Number.isFinite(eh) ? eh : 0,
            endMin: Number.isFinite(em) ? em : 0,
        };
    });
}

// --- Multi-Timeframe Filter ---
const mtfFilter = new MultiTimeframeFilter({
    symbols: cfg.symbols,
    htfInterval: cfg.htfInterval,
    emaPeriod: cfg.htfEmaPeriod,
});

// --- Session Filter ---
const sessionFilter = new SessionFilter({
    sessions: parseTradingSessions(cfg.tradingSessions),
    enabled: cfg.sessionFilterEnabled,
    flattenHour: cfg.flattenHour,
    flattenMin: cfg.flattenMin,
});

// --- Portfolio Risk Manager ---
const portfolioRisk = new PortfolioRiskManager({
    maxTotalExposurePct: cfg.maxTotalExposurePct,
    maxSingleAssetPct: cfg.maxSingleAssetPct,
    maxOpenPositions: cfg.maxOpenPositions,
});

// --- Regime Detector ---
const regimeDetector = new RegimeDetector();

// --- Order Book Analyzer ---
const orderbookAnalyzer = new OrderBookAnalyzer({ depthLevels: 20, imbalanceThreshold: 1.5 });

// --- ML Signal Filter ---
const mlFilter = new MLSignalFilter({ minScore: 0.5, minTrainingSamples: 30, retrainEvery: 20 });

// --- News Gate (ForexFactory) ---
const newsGate = new NewsGate({
    enabled: cfg.newsGateEnabled,
    feedUrl: cfg.newsFeedUrl,
    minImpact: cfg.newsMinImpact,
    blockBeforeMin: cfg.newsBlockBeforeMin,
    blockAfterMin: cfg.newsBlockAfterMin,
    mediumWindowMin: cfg.newsMediumWindowMin,
    mediumSizeMultiplier: cfg.newsMediumSizeMultiplier,
});

// --- Setup Learner ---
const setupLearner = new SetupLearner({ minTrades: cfg.setupLearningMinTrades });

// --- Metrics ---
startMetricsServer(cfg.metricsPort);
metrics.portfolioBalance.set({}, initialBalance);

// ============================================================
// 2. Wire the pipeline
// ============================================================

const activePositions = stateStore.getActivePositions();
if (activePositions.size > 0) {
    logger.info({ positions: [...activePositions.keys()] }, '📂 Restored active positions');
    metrics.activePositions.set({}, activePositions.size);
}

// Anti-overtrading: per-symbol entry cooldown tracking
const lastEntryAt = new Map();

function getBalance() {
    return cfg.paperTrading ? paperTrader?.balance ?? initialBalance : firewall.portfolioBalance;
}

function persistState() {
    stateStore.update({
        portfolioBalance: getBalance(),
        dailyPnL: firewall._dailyPnL,
        killSwitch: firewall.isKilled,
        activePositions: Object.fromEntries(activePositions),
    });
}

/**
 * Close a position — works for both live and paper mode.
 */
async function closePosition(signal, exitReason) {
    const pos = activePositions.get(signal.symbol);
    if (!pos) return;

    try {
        let pnl, orderResponse;

        if (cfg.paperTrading && paperTrader) {
            const result = paperTrader.closePosition(signal.symbol, signal.price);
            pnl = result?.pnl ?? 0;
            orderResponse = { orderId: 'PAPER', symbol: signal.symbol, executedQty: pos.size, isDryRun: false };
        } else {
            const exitResult = {
                decision: RiskDecision.APPROVED,
                adjustedPositionSize: pos.size,
                stopLossPrice: 0, takeProfitPrice: 0, riskAmount: 0,
                reason: exitReason,
                originalSignal: { ...signal },
            };
            const exitSignal = { ...signal };
            if (signal.type === 'LONG_EXIT' || pos.side === 'LONG') exitSignal.type = 'SHORT_ENTRY';
            if (signal.type === 'SHORT_EXIT' || pos.side === 'SHORT') exitSignal.type = 'LONG_ENTRY';
            exitResult.originalSignal = exitSignal;

            await rateLimiter.acquire(1);
            const startMs = Date.now();
            orderResponse = await circuitBreaker.execute(() => executor.execute(exitResult));
            metrics.orderLatency.observe((Date.now() - startMs) / 1000);

            pnl = pos.side === 'LONG'
                ? (signal.price - pos.entryPrice) * pos.size
                : (pos.entryPrice - signal.price) * pos.size;

            slippageTracker.record({
                symbol: signal.symbol,
                side: pos.side === 'LONG' ? 'SELL' : 'BUY',
                expectedPrice: signal.price,
                actualPrice: parseFloat(orderResponse.avgPrice || signal.price),
                quantity: pos.size,
            });
        }

        // Record for Kelly + ML
        kellySizer.recordTrade(pnl);
        const signalId = `${signal.symbol}-${pos.timestamp}`;
        mlFilter.recordOutcome(signalId, pnl);

        firewall.recordPnL(pnl, signal.symbol);
        activePositions.delete(signal.symbol);
        trailingStop.removeStop(signal.symbol);
        stateStore.removeActivePosition(signal.symbol);

        let setupSnapshot = null;
        if (cfg.setupLearningEnabled && pos.setupContext) {
            setupLearner.record(pos.setupContext, pnl);
            setupSnapshot = setupLearner.getProfile(pos.setupContext);
        }

        stateStore.addTrade({
            symbol: signal.symbol,
            pnl,
            exitReason,
            timestamp: Date.now(),
            regime: pos.setupContext?.regime,
            session: pos.setupContext?.session,
            setupWeight: setupSnapshot?.weight,
        });
        persistState();

        metrics.activePositions.set({}, activePositions.size);
        metrics.dailyPnL.set({}, firewall._dailyPnL);
        metrics.portfolioBalance.set({}, getBalance());

        await notifier.sendAlert(AlertType.ORDER_FILLED, {
            symbol: signal.symbol,
            side: pos.side === 'LONG' ? 'SELL' : 'BUY',
            quantity: pos.size,
            avgPrice: signal.price,
            orderId: orderResponse.orderId,
            isDryRun: orderResponse.isDryRun || cfg.paperTrading,
        });

        const modeTag = cfg.paperTrading ? '[PAPER] ' : '';
        logger.info({ symbol: signal.symbol, pnl: pnl.toFixed(2), exitReason }, `${modeTag}Position closed — P&L: $${pnl.toFixed(2)}`);

    } catch (err) {
        if (err.code === 'CIRCUIT_OPEN') {
            logger.warn({ symbol: signal.symbol, retryMs: err.retryAfterMs }, '🔴 Exit blocked by circuit breaker');
        } else {
            logger.error({ err, signal }, 'Failed to execute exit order');
        }
        metrics.ordersFailed.inc({ reason: 'exit' });
    }
}

/**
 * Main signal handler — the v5 8-gate pipeline.
 */
async function handleSignal(signal) {
    logger.info({ type: signal.type, symbol: signal.symbol, price: signal.price }, '📡 Signal received');
    metrics.signalsTotal.inc({ symbol: signal.symbol, type: signal.type });

    // --- EXIT signals: process only when position exists (reduce false EXIT churn) ---
    if (signal.type.includes('EXIT')) {
        if (!activePositions.has(signal.symbol)) {
            metrics.signalsRejected.inc({ reason: 'exit_without_position' });
            return;
        }
        notifier.sendAlert(AlertType.SIGNAL_DETECTED, signal).catch(() => { });
        await closePosition(signal, `RSI_EXIT (${signal.type})`);
        return;
    }

    // Entry signal notification only after basic quality checks

    // --- ENTRY signals: run through ALL 8+ gates ---

    // Gate 1: Already in position?
    if (activePositions.has(signal.symbol)) {
        logger.info({ symbol: signal.symbol }, 'Already in position — skipping');
        metrics.signalsRejected.inc({ reason: 'already_in_position' });
        return;
    }

    // Gate 1.5: Confidence floor (tighten low-quality entries)
    const confidence = Number(signal.confidence ?? 0);
    if (confidence < cfg.minEntryConfidence) {
        logger.info({ symbol: signal.symbol, confidence, min: cfg.minEntryConfidence }, '⛔ Blocked by confidence floor');
        metrics.signalsRejected.inc({ reason: 'low_confidence' });
        return;
    }

    // Gate 1.6: Per-symbol cooldown (reduce overtrading/chop)
    const lastTs = lastEntryAt.get(signal.symbol) ?? 0;
    const since = Date.now() - lastTs;
    if (since < cfg.entryCooldownMs) {
        logger.info({ symbol: signal.symbol, waitMs: cfg.entryCooldownMs - since }, '⏱️ Blocked by entry cooldown');
        metrics.signalsRejected.inc({ reason: 'cooldown' });
        return;
    }

    // Gate 2: Circuit breaker
    const cbCheck = circuitBreaker.canExecute();
    if (!cbCheck.allowed) {
        logger.warn({ retryMs: cbCheck.retryAfterMs }, '🔴 Signal blocked by circuit breaker');
        metrics.signalsRejected.inc({ reason: 'circuit_breaker' });
        return;
    }

    // Gate 3: Session filter
    const sessionCheck = sessionFilter.checkEntry(signal.type);
    if (!sessionCheck.allowed) {
        logger.info({ reason: sessionCheck.reason }, '⏰ Blocked by session filter');
        metrics.signalsRejected.inc({ reason: 'session' });
        return;
    }

    // Gate 3.5: News/event filter (ForexFactory)
    const newsCheck = await newsGate.check(signal.symbol);
    if (!newsCheck.allowed) {
        logger.info({ symbol: signal.symbol, reason: newsCheck.reason, event: newsCheck.event, minutesToEvent: newsCheck.minutesToEvent }, '🗞️ Blocked by news gate');
        metrics.signalsRejected.inc({ reason: 'news' });
        return;
    }
    let sizeMultiplier = Number(newsCheck.sizeMultiplier ?? 1);
    let patternScore = 50;
    if (sizeMultiplier < 1) {
        logger.info({ symbol: signal.symbol, sizeMultiplier, reason: newsCheck.reason }, '🗞️ Medium-impact news: reducing position size');
    }

    // Gate 4: Regime detector — check if strategy is appropriate
    const candleHistory = scanner.candles.get(signal.symbol) ?? [];
    const regimeResult = regimeDetector.detect(signal.symbol, candleHistory);
    const regimeCheck = regimeDetector.checkSignal(signal.symbol, signal.type, 'breakout');

    // Ranging override: allow only very strong entry-quality signals in ranging regime
    const volRatio = (signal.avgVolume && signal.avgVolume > 0)
        ? (signal.volume / signal.avgVolume)
        : 0;
    const adxUnreliable = (regimeResult.adx ?? 0) <= 1;

    const rangingOverride = (
        cfg.rangingOverrideEnabled &&
        regimeResult.regime === 'RANGING' &&
        signal.type.includes('ENTRY') &&
        confidence >= cfg.rangingOverrideMinConfidence &&
        volRatio >= cfg.rangingOverrideMinVolRatio
    );

    // ADX fallback: when ADX is unreliable/near-zero, allow strong entry candidates
    const adxFallbackOverride = (
        signal.type.includes('ENTRY') &&
        adxUnreliable &&
        confidence >= 0.55 &&
        volRatio >= 1.3
    );

    if (!regimeCheck.allowed && !rangingOverride && !adxFallbackOverride) {
        logger.info({ regime: regimeResult.regime, reason: regimeCheck.reason, confidence, volRatio: Number(volRatio.toFixed(2)) }, '📊 Blocked by regime filter');
        metrics.signalsRejected.inc({ reason: 'regime' });
        return;
    }

    if (rangingOverride) {
        logger.info({ symbol: signal.symbol, confidence, volRatio: Number(volRatio.toFixed(2)) }, '✅ RANGING override applied (high-quality entry)');
    }
    if (adxFallbackOverride) {
        logger.info({ symbol: signal.symbol, adx: regimeResult.adx, confidence, volRatio: Number(volRatio.toFixed(2)) }, '✅ ADX fallback override applied (ADX unreliable)');
    }

    logger.info({ regime: regimeResult.regime, adx: regimeResult.adx.toFixed(1) }, `📊 Regime: ${regimeResult.regime}`);

    const sessionNow = sessionFilter.isSessionActive();
    const setupCtx = {
        symbol: signal.symbol,
        session: sessionNow.currentSession || 'UNKNOWN',
        regime: regimeResult.regime,
    };
    const setupProfile = cfg.setupLearningEnabled ? setupLearner.getProfile(setupCtx) : { weight: 1, status: 'disabled' };
    if (setupProfile.weight < 1) {
        sizeMultiplier *= setupProfile.weight;
        logger.info({ symbol: signal.symbol, setup: setupProfile.key, weight: setupProfile.weight, status: setupProfile.status, trades: setupProfile.trades, winRate: Number((setupProfile.winRate || 0).toFixed(1)) }, '🧠 Setup learning downweight applied');
    }

    // Gate 4.5: Tight trend-strength requirement for breakout entries
    // If ADX invalid/zero, don't hard-block (let later gates decide).
    if (regimeResult.adx > 0 && regimeResult.adx < 22 && !rangingOverride && !adxFallbackOverride) {
        logger.info({ symbol: signal.symbol, adx: regimeResult.adx.toFixed(1) }, '⛔ Blocked by weak trend (ADX<22)');
        metrics.signalsRejected.inc({ reason: 'weak_trend' });
        return;
    }

    // Gate 5: MTF trend alignment
    const mtfCheck = mtfFilter.checkAlignment(signal.symbol, signal.type);
    if (!mtfCheck.allowed) {
        logger.warn({ symbol: signal.symbol, trend: mtfCheck.trend }, '⛔ Blocked by MTF filter');
        metrics.signalsMtfBlocked.inc({ symbol: signal.symbol });
        notifier.sendAlert(AlertType.SIGNAL_REJECTED, { signal, reason: mtfCheck.reason }).catch(() => { });
        return;
    }

    // Gate 5.5: Pattern engine (engulfing / pin-bar / momentum)
    if (cfg.patternEngineEnabled) {
        const p = analyzePatterns(signal.type, candleHistory);
        patternScore = p.score;

        if (p.score < cfg.patternMinScore) {
            logger.info({ symbol: signal.symbol, patternScore: p.score, min: cfg.patternMinScore, direction: p.direction, matched: p.matched }, '🕯️⛔ Blocked by pattern engine');
            metrics.signalsRejected.inc({ reason: 'pattern' });
            return;
        }

        if (p.conflict) {
            sizeMultiplier *= 0.7;
            logger.info({ symbol: signal.symbol, patternScore: p.score, direction: p.direction, matched: p.matched, sizeMultiplier: Number(sizeMultiplier.toFixed(3)) }, '🕯️⚠️ Pattern conflict detected — reducing size instead of blocking');
        } else {
            logger.info({ symbol: signal.symbol, patternScore: p.score, direction: p.direction, matched: p.matched }, '🕯️✅ Pattern gate passed');
        }
    }

    // Gate 6: Order book confirmation
    const obConfirm = orderbookAnalyzer.confirmSignal(signal.symbol, signal.type);
    if (!obConfirm.confirmed) {
        logger.info({ reason: obConfirm.reason }, '📖 Blocked by orderbook');
        metrics.signalsRejected.inc({ reason: 'orderbook' });
        return;
    }
    const obBoost = obConfirm.boost; // 1.0 neutral, 1.2 aligned

    // Gate 7: Portfolio-level risk
    const kellyResult = kellySizer.getOptimalRisk(cfg.riskPerTradePct, (signal.confidence ?? 0.7) * obBoost);
    firewall.updateRiskPct?.(kellyResult.riskPct); // dynamic sizing

    const portfolioCheck = portfolioRisk.evaluate({
        symbol: signal.symbol,
        notionalValue: signal.price * 0.01, // estimated
        portfolioBalance: getBalance(),
        activePositions,
    });
    if (!portfolioCheck.allowed) {
        logger.warn({ reason: portfolioCheck.reason }, '⛔ Blocked by portfolio risk');
        metrics.signalsRejected.inc({ reason: 'portfolio_risk' });
        return;
    }

    // Gate 8: Risk Firewall (per-trade sizing)
    const riskResult = firewall.evaluate(signal);
    if (riskResult.decision === RiskDecision.REJECTED) {
        logger.warn({ reason: riskResult.reason }, '⛔ Rejected by risk firewall');
        metrics.signalsRejected.inc({ reason: 'risk_firewall' });
        notifier.sendAlert(AlertType.SIGNAL_REJECTED, { signal, reason: riskResult.reason }).catch(() => { });
        return;
    }

    // Gate 8.5: Explicit minimum reward:risk guard (video-aligned)
    const rrRisk = Math.abs(signal.price - riskResult.stopLossPrice);
    const rrReward = Math.abs(riskResult.takeProfitPrice - signal.price);
    const rr = rrRisk > 0 ? rrReward / rrRisk : 0;
    if (rr < cfg.minRewardRisk) {
        logger.info({ symbol: signal.symbol, rr: Number(rr.toFixed(2)), minRR: cfg.minRewardRisk }, '⛔ Blocked by minimum R:R pre-check');
        metrics.signalsRejected.inc({ reason: 'min_rr' });
        return;
    }

    if (sizeMultiplier < 1) {
        const before = riskResult.adjustedPositionSize;
        riskResult.adjustedPositionSize = Math.max(0.0001, before * sizeMultiplier);
        logger.info({ symbol: signal.symbol, before, after: riskResult.adjustedPositionSize, sizeMultiplier: Number(sizeMultiplier.toFixed(3)) }, '📏 Position size reduced by intelligence/news learning layer');
    }

    // Gate 9 (soft): ML signal filter — score but don't hard-block early on
    const mlScore = mlFilter.score(signal, {
        regime: regimeResult.regime,
        bidAskImbalance: orderbookAnalyzer.getSignal(signal.symbol)?.bidAskImbalance ?? 1,
        atrPercentile: regimeResult.bbPercentile ?? 50,
    });
    if (!mlScore.allowed && mlFilter.classifier.isTrained) {
        logger.info({ score: mlScore.score, reason: mlScore.reason }, '🧠 Blocked by ML filter');
        metrics.signalsRejected.inc({ reason: 'ml_filter' });
        return;
    }

    // Gate 10: Composite intelligence score (TradingView-style multi-factor)
    if (cfg.intelligenceGateEnabled) {
        const iq = scoreIntelligence({
            signal,
            regimeResult,
            mtfCheck,
            obConfirm,
            mlScore,
            newsRiskScore: Number(newsCheck.newsRiskScore ?? 100),
            patternScore,
        });
        if (iq.score < cfg.intelligenceMinScore) {
            logger.info({ symbol: signal.symbol, score: iq.score, min: cfg.intelligenceMinScore, components: iq.components }, '🧠⛔ Blocked by intelligence score');
            metrics.signalsRejected.inc({ reason: 'intelligence_score' });
            return;
        }
        logger.info({ symbol: signal.symbol, score: iq.score, components: iq.components }, '🧠✅ Intelligence gate passed');
    }

    metrics.signalsApproved.inc({ symbol: signal.symbol });
    notifier.sendAlert(AlertType.SIGNAL_DETECTED, signal).catch(() => { });
    logger.info({
        kelly: `${kellyResult.riskPct}%`,
        regime: regimeResult.regime,
        mlScore: mlScore.score,
        obBias: obConfirm.reason,
    }, '✅ All gates passed — executing');

    // --- Execute the trade ---
    try {
        let orderResponse;

        if (cfg.paperTrading && paperTrader) {
            orderResponse = paperTrader.openPosition(
                signal.symbol,
                signal.type === 'LONG_ENTRY' ? 'LONG' : 'SHORT',
                signal.price,
                riskResult.adjustedPositionSize,
            );
            if (!orderResponse) return;
        } else {
            await rateLimiter.acquire(1);
            const startMs = Date.now();
            orderResponse = await circuitBreaker.execute(() =>
                limitExecutor.execute(riskResult, signal.price)
            );
            metrics.orderLatency.observe((Date.now() - startMs) / 1000);

            slippageTracker.record({
                symbol: signal.symbol,
                side: signal.type === 'LONG_ENTRY' ? 'BUY' : 'SELL',
                expectedPrice: signal.price,
                actualPrice: parseFloat(orderResponse.avgPrice || signal.price),
                quantity: riskResult.adjustedPositionSize,
            });
        }

        metrics.ordersTotal.inc({ symbol: signal.symbol });

        const position = {
            entryPrice: signal.price,
            size: riskResult.adjustedPositionSize,
            side: signal.type === 'LONG_ENTRY' ? 'LONG' : 'SHORT',
            orderId: orderResponse.orderId,
            timestamp: Date.now(),
            setupContext: setupCtx,
        };
        activePositions.set(signal.symbol, position);
        stateStore.setActivePosition(signal.symbol, position);
        lastEntryAt.set(signal.symbol, Date.now());

        // Initialize trailing stop
        const atr = calcATR(candleHistory, cfg.atrPeriod);
        trailingStop.initStop(signal.symbol, position.side, signal.price, riskResult.stopLossPrice, atr);

        persistState();
        metrics.activePositions.set({}, activePositions.size);

        const modeTag = cfg.paperTrading ? '[PAPER] ' : '';
        await notifier.sendAlert(AlertType.ORDER_FILLED, {
            symbol: orderResponse.symbol,
            side: signal.type === 'LONG_ENTRY' ? 'BUY' : 'SELL',
            quantity: orderResponse.executedQty,
            avgPrice: orderResponse.avgPrice || signal.price,
            orderId: orderResponse.orderId,
            isDryRun: orderResponse.isDryRun || cfg.paperTrading,
        });

        logger.info({
            symbol: signal.symbol, side: position.side, size: position.size,
            kelly: `${kellyResult.riskPct}%`, regime: regimeResult.regime,
        }, `${modeTag}Position opened`);

    } catch (err) {
        if (err.code === 'CIRCUIT_OPEN') {
            logger.warn({ retryMs: err.retryAfterMs }, '🔴 Order blocked by circuit breaker');
        } else {
            logger.error({ err, signal }, '❌ Order execution failed');
            circuitBreaker.recordFailure(err);
        }
        metrics.ordersFailed.inc({ reason: 'entry' });
    }
}

// Wire signal events
scanner.on('signal', handleSignal);

// ============================================================
// 3. Trailing stop updates on every candle
// ============================================================

const originalHandleKline = scanner._handleKline.bind(scanner);
scanner._handleKline = function (symbol, k) {
    originalHandleKline(symbol, k);

    if (k?.x) {
        const close = parseFloat(k.c || k.close || 0);
        if (close <= 0) return;

        // Update paper trader prices
        if (cfg.paperTrading && paperTrader) {
            paperTrader.updatePrices(new Map([[symbol, close]]));
        }

        // Feed orderbook VWAP
        orderbookAnalyzer.feedTrade(symbol, close, parseFloat(k.v || k.volume || 0));

        // Update trailing stop
        if (activePositions.has(symbol)) {
            const candles = scanner.candles.get(symbol) ?? [];
            const atr = calcATR(candles, cfg.atrPeriod);
            const tsResult = trailingStop.update(symbol, close, atr);

            if (tsResult?.triggered) {
                logger.info({ symbol, stopPrice: tsResult.newStop }, '🔔 Trailing stop triggered');
                const exitSignal = {
                    type: activePositions.get(symbol)?.side === 'LONG' ? 'LONG_EXIT' : 'SHORT_EXIT',
                    symbol, price: tsResult.newStop,
                    stopLoss: 0, confidence: 1, volume: 0, avgVolume: 0, rsi: 0,
                    timestamp: Date.now(),
                };
                closePosition(exitSignal, 'TRAILING_STOP').catch(err => {
                    logger.error({ err, symbol }, 'Failed to close on trailing stop');
                });
            }
        }
    }
};

// ============================================================
// 4. Auto-Flatten (end-of-day force close)
// ============================================================

if (cfg.autoFlattenEnabled) {
    sessionFilter.startFlattenTimer(async () => {
        const openSymbols = [...activePositions.keys()];
        if (openSymbols.length === 0) {
            logger.info('🔔 Flatten time — no open positions');
            return;
        }

        logger.warn({ positions: openSymbols }, '🔔 AUTO-FLATTEN: closing all positions');

        for (const symbol of openSymbols) {
            const pos = activePositions.get(symbol);
            if (!pos) continue;

            const candles = scanner.candles.get(symbol) ?? [];
            const lastPrice = candles.length > 0 ? candles[candles.length - 1].close : pos.entryPrice;

            const exitSignal = {
                type: pos.side === 'LONG' ? 'LONG_EXIT' : 'SHORT_EXIT',
                symbol, price: lastPrice,
                stopLoss: 0, confidence: 1, volume: 0, avgVolume: 0, rsi: 0,
                timestamp: Date.now(),
            };

            await closePosition(exitSignal, 'AUTO_FLATTEN').catch(err => {
                logger.error({ err, symbol }, 'Flatten close failed');
            });
        }

        const modeTag = cfg.paperTrading ? '[PAPER] ' : '';
        logger.info(`${modeTag}Auto-flatten complete — ${openSymbols.length} positions closed`);

        if (cfg.paperTrading && paperTrader) {
            const summary = paperTrader.getSummary();
            logger.info({ ...summary }, '📄 Paper trading summary after flatten');
        }
    });
}

// ============================================================
// 5. Kill-switch handler
// ============================================================

firewall.on('shutdown', async (data) => {
    logger.error('🛑 KILL SWITCH — shutting down all trading');
    scanner.stop();
    mtfFilter.stop();
    sessionFilter.stopFlattenTimer();
    persistState();
    metrics.killSwitchActive.set({}, 1);
    await notifier.sendKillSwitchAlert(data);
    logger.info('Trading halted. Waiting for manual intervention.');
});

// ============================================================
// 6. Daily P&L summary
// ============================================================

function scheduleDailySummary() {
    const now = new Date();
    const nextMidnight = new Date(Date.UTC(
        now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0
    ));
    const msUntilMidnight = nextMidnight.getTime() - now.getTime();

    setTimeout(async () => {
        const summary = firewall.getDailySummary();
        await notifier.sendDailySummary(summary);
        logger.info({ summary }, '📊 Daily P&L summary sent');

        if (cfg.paperTrading && paperTrader) {
            logger.info({ ...paperTrader.getSummary() }, '📄 Paper trading daily report');
        }

        const slipStats = slippageTracker.getStats();
        if (slipStats.count > 0) logger.info({ ...slipStats }, '📊 Slippage report');

        const kellyStats = kellySizer.getOptimalRisk(cfg.riskPerTradePct);
        logger.info({ ...kellyStats }, '📐 Kelly sizer report');

        const cbStatus = circuitBreaker.getStatus();
        logger.info({ ...cbStatus }, '⚡ Circuit breaker status');

        const mlStats = mlFilter.getStats();
        logger.info({ ...mlStats }, '🧠 ML filter report');

        const leStats = limitExecutor.getStats();
        logger.info({ ...leStats }, '💱 Limit executor report');

        stateStore.checkDayRollover(getBalance());
        scheduleDailySummary();
    }, msUntilMidnight);

    logger.info({ msUntilMidnight, nextMidnight: nextMidnight.toISOString() }, 'Daily summary scheduled');
}

scheduleDailySummary();

// ============================================================
// 7. Start all systems
// ============================================================

const schedule = sessionFilter.getSchedule();
logger.info({ schedule }, '📅 Trading schedule');
logger.info({
    gates: ['Circuit Breaker', 'Session', 'News', 'Regime', 'MTF', 'Pattern', 'Orderbook', 'Portfolio Risk', 'Risk Firewall', 'ML Filter', 'Intelligence Score', 'Setup Learning'],
    totalGates: 12,
}, '🔒 Signal pipeline configured');

scanner.start();
mtfFilter.start();

// Graceful shutdown
async function gracefulShutdown(sig) {
    logger.info({ signal: sig }, 'Shutting down...');
    scanner.stop();
    mtfFilter.stop();
    sessionFilter.stopFlattenTimer();

    const summary = firewall.getDailySummary();
    if (summary.totalTrades > 0) {
        await notifier.sendDailySummary(summary);
    }

    if (cfg.paperTrading && paperTrader) {
        logger.info({ ...paperTrader.getSummary() }, '📄 Final paper trading report');
    }

    persistState();
    logger.info('State persisted to disk');
    process.exit(0);
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

const modeLabel = cfg.paperTrading ? '📄 Paper trading' : cfg.dryRun ? '🧪 Dry-run' : '🔴 LIVE trading';
logger.info(`🚀 ${modeLabel} bot is running with 12-gate pipeline. Press Ctrl+C to stop.`);
