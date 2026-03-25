// ============================================================
// config.mjs — Fail-fast environment variable loader
// Loads .env via dotenv, validates all required keys, and
// exports a frozen config object. Crashes hard on missing keys.
// SECURITY: This module is the ONLY place env vars are read.
// ============================================================

import { config as dotenvConfig } from 'dotenv';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
dotenvConfig({ path: resolve(__dirname, '..', '.env') });

const REQUIRED_KEYS = [
    'BINANCE_API_KEY',
    'BINANCE_API_SECRET',
    'TELEGRAM_BOT_TOKEN',
    'TELEGRAM_CHAT_ID',
];

/**
 * Validates that all required environment variables are set.
 * Crashes the process immediately if any are missing.
 */
function validateEnv() {
    const missing = REQUIRED_KEYS.filter((k) => !process.env[k]);
    if (missing.length > 0) {
        console.error(
            `\n❌  FATAL: Missing required environment variables:\n` +
            missing.map((k) => `   • ${k}`).join('\n') +
            `\n\nCopy .env.example to .env and fill in your values.\n`
        );
        process.exit(1);
    }
}

/**
 * Parses a numeric env var with a fallback default.
 * @param {string} key
 * @param {number} fallback
 * @returns {number}
 */
function num(key, fallback) {
    const raw = process.env[key];
    if (raw === undefined || raw === '') return fallback;
    const parsed = Number(raw);
    if (Number.isNaN(parsed)) {
        console.error(`❌  FATAL: ${key}="${raw}" is not a valid number.`);
        process.exit(1);
    }
    return parsed;
}

validateEnv();

/** @type {Readonly<import('./types.mjs').AppConfig>} */
const cfg = Object.freeze({
    // --- Binance ---
    binanceApiKey: process.env.BINANCE_API_KEY,
    binanceApiSecret: process.env.BINANCE_API_SECRET,

    // --- Telegram ---
    telegramBotToken: process.env.TELEGRAM_BOT_TOKEN,
    telegramChatId: process.env.TELEGRAM_CHAT_ID,

    // --- Risk ---
    riskPerTradePct: num('RISK_PER_TRADE_PCT', 1.5),
    maxDailyDrawdownPct: num('MAX_DAILY_DRAWDOWN_PCT', 5),

    // --- Trading ---
    dryRun: (process.env.DRY_RUN ?? 'true').toLowerCase() === 'true',
    symbols: (process.env.SYMBOLS ?? 'BTCUSDT').split(',').map((s) => s.trim()),
    klineInterval: process.env.KLINE_INTERVAL ?? '5m',

    // --- Strategy ---
    strategyMode: process.env.STRATEGY_MODE ?? 'breakout', // breakout | scalp_1m
    breakoutLookback: num('BREAKOUT_LOOKBACK', 20),
    volumeMultiplier: num('VOLUME_MULTIPLIER', 2.0),
    rsiOverbought: num('RSI_OVERBOUGHT', 70),
    rsiOversold: num('RSI_OVERSOLD', 30),

    // --- 1-Min Scalping profile ---
    scalpEmaFast: num('SCALP_EMA_FAST', 9),
    scalpEmaSlow: num('SCALP_EMA_SLOW', 21),
    scalpMinVolMult: num('SCALP_MIN_VOL_MULT', 1.1),
    scalpRsiLongMin: num('SCALP_RSI_LONG_MIN', 52),
    scalpRsiShortMax: num('SCALP_RSI_SHORT_MAX', 48),
    minRewardRisk: num('MIN_REWARD_RISK', 2.0),

    // --- Trailing Stop ---
    atrMultiplier: num('ATR_MULTIPLIER', 2.0),
    atrPeriod: num('ATR_PERIOD', 14),

    // --- Multi-Timeframe Filter ---
    htfInterval: process.env.HTF_INTERVAL ?? '1h',
    htfEmaPeriod: num('HTF_EMA_PERIOD', 50),

    // --- Portfolio Risk ---
    maxTotalExposurePct: num('MAX_TOTAL_EXPOSURE_PCT', 300),
    maxSingleAssetPct: num('MAX_SINGLE_ASSET_PCT', 50),
    maxOpenPositions: num('MAX_OPEN_POSITIONS', 5),

    // --- Paper Trading ---
    paperTrading: (process.env.PAPER_TRADING ?? 'false').toLowerCase() === 'true',

    // --- Metrics ---
    metricsPort: num('METRICS_PORT', 9090),

    // --- Session Filter ---
    sessionFilterEnabled: (process.env.SESSION_FILTER ?? 'true').toLowerCase() === 'true',
    tradingSessions: process.env.TRADING_SESSIONS ?? 'Asian:0:0-3:0,London:7:0-9:0,US:13:0-17:0',

    // --- Auto-Flatten ---
    autoFlattenEnabled: (process.env.AUTO_FLATTEN ?? 'true').toLowerCase() === 'true',
    flattenHour: num('FLATTEN_HOUR', 22),
    flattenMin: num('FLATTEN_MIN', 0),

    // --- Entry Quality Controls ---
    minEntryConfidence: num('MIN_ENTRY_CONFIDENCE', 0.35),
    entryCooldownMs: num('ENTRY_COOLDOWN_MS', 900000),

    // --- Ranging override (prevents zero-trade deadlock) ---
    rangingOverrideEnabled: (process.env.RANGING_OVERRIDE_ENABLED ?? 'true').toLowerCase() === 'true',
    rangingOverrideMinConfidence: num('RANGING_OVERRIDE_MIN_CONFIDENCE', 0.75),
    rangingOverrideMinVolRatio: num('RANGING_OVERRIDE_MIN_VOL_RATIO', 2.0),

    // --- Intelligence Layer ---
    intelligenceGateEnabled: (process.env.INTELLIGENCE_GATE_ENABLED ?? 'true').toLowerCase() === 'true',
    intelligenceMinScore: num('INTELLIGENCE_MIN_SCORE', 75),

    // --- News Gate (ForexFactory) ---
    newsGateEnabled: (process.env.NEWS_GATE_ENABLED ?? 'true').toLowerCase() === 'true',
    newsFeedUrl: process.env.NEWS_FEED_URL ?? 'https://nfs.faireconomy.media/ff_calendar_thisweek.xml',
    newsMinImpact: process.env.NEWS_MIN_IMPACT ?? 'HIGH',
    newsBlockBeforeMin: num('NEWS_BLOCK_BEFORE_MIN', 30),
    newsBlockAfterMin: num('NEWS_BLOCK_AFTER_MIN', 20),
    newsMediumWindowMin: num('NEWS_MEDIUM_WINDOW_MIN', 45),
    newsMediumSizeMultiplier: num('NEWS_MEDIUM_SIZE_MULTIPLIER', 0.7),

    // --- Setup Learning ---
    setupLearningEnabled: (process.env.SETUP_LEARNING_ENABLED ?? 'true').toLowerCase() === 'true',
    setupLearningMinTrades: num('SETUP_LEARNING_MIN_TRADES', 8),

    // --- Pattern Engine ---
    patternEngineEnabled: (process.env.PATTERN_ENGINE_ENABLED ?? 'true').toLowerCase() === 'true',
    patternMinScore: num('PATTERN_MIN_SCORE', 45),

    // --- System ---
    logLevel: process.env.LOG_LEVEL ?? 'info',
});

export default cfg;
