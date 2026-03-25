// ============================================================
// dry-run.mjs — End-to-end smoke test (v4)
// 19 test suites covering all Phase 1–4 features.
// ============================================================

import { SignalScanner } from '../skills/signal-scanner/scripts/scanner.mjs';
import { RiskFirewall } from '../skills/risk-firewall/scripts/firewall.mjs';
import { OrderExecutor } from '../skills/order-executor/scripts/executor.mjs';
import { NotificationRouter } from '../skills/notification-router/scripts/notifier.mjs';
import { RiskDecision, AlertType, SignalType } from '../src/constants.mjs';
import { loadDryRunFilters, adjustQuantity, adjustPrice, validateMinNotional, floorToStep } from '../src/exchange-info.mjs';
import { StateStore } from '../src/state-store.mjs';
import { calcATR, TrailingStopManager } from '../src/trailing-stop.mjs';
import { MultiTimeframeFilter } from '../src/mtf-filter.mjs';
import { RateLimiter } from '../src/rate-limiter.mjs';
import { SlippageTracker } from '../src/slippage-tracker.mjs';
import { PaperTrader } from '../src/paper-trader.mjs';
import { UserDataStream } from '../src/user-data-stream.mjs';
import { BaseStrategy, StrategyManager } from '../src/strategy-base.mjs';
import { MeanReversionStrategy } from '../skills/strategies/mean-reversion.mjs';
import { GridTradingStrategy } from '../skills/strategies/grid-trading.mjs';
import { PortfolioRiskManager } from '../src/portfolio-risk.mjs';

const SYMBOL = 'BTCUSDT';
let passed = 0;
let failed = 0;

function assert(condition, message) {
    if (condition) { console.log(`  ✅ ${message}`); passed++; }
    else { console.error(`  ❌ ${message}`); failed++; }
}

console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
console.log('  DRY-RUN SMOKE TEST v4');
console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');

// ============================================================
// Test 1: Signal Scanner
// ============================================================
console.log('\n📡 Test 1: Signal Scanner');
const scanner = new SignalScanner({ symbols: [SYMBOL], interval: '5m', lookback: 5, volumeMultiplier: 2.0, rsiOverbought: 70, rsiOversold: 30 });
let detectedSignal = null;
scanner.on('signal', (sig) => { detectedSignal = sig; });
for (let i = 0; i < 4; i++) {
    scanner.injectCandle(SYMBOL, { openTime: Date.now() - (5 - i) * 300000, open: 50000 - 50 + i * 10, high: 50050, low: 49900, close: 50000 + i * 10, volume: 100 + i * 5, closeTime: Date.now() - (4 - i) * 300000, isFinal: true });
}
scanner.injectCandle(SYMBOL, { openTime: Date.now() - 300000, open: 50040, high: 50200, low: 50030, close: 50150, volume: 500, closeTime: Date.now(), isFinal: true });
assert(detectedSignal !== null, 'Signal emitted');
assert(detectedSignal?.type === 'LONG_ENTRY', `Type: ${detectedSignal?.type}`);
assert(detectedSignal?.price > 50000, `Price above base`);

// ============================================================
// Test 2: Risk Firewall
// ============================================================
console.log('\n🛡️ Test 2: Risk Firewall');
const firewall = new RiskFirewall({ riskPerTradePct: 1.5, maxDailyDrawdownPct: 5, portfolioBalance: 10000 });
const riskResult = firewall.evaluate(detectedSignal);
assert(riskResult.decision === RiskDecision.APPROVED, 'Approved');
assert(riskResult.adjustedPositionSize > 0, `Size: ${riskResult.adjustedPositionSize}`);
assert(riskResult.riskAmount <= 150, `Risk ≤ $150`);

// ============================================================
// Test 3: Kill Switch
// ============================================================
console.log('\n🛑 Test 3: Kill Switch');
let ksf = false;
firewall.on('shutdown', () => { ksf = true; });
firewall.recordPnL(-510, 'BTCUSDT');
assert(ksf, 'Kill-switch fired');
assert(firewall.isKilled, 'Active');
assert(firewall.evaluate(detectedSignal).decision === RiskDecision.REJECTED, 'Rejected');

// ============================================================
// Test 4: Exchange Info
// ============================================================
console.log('\n📐 Test 4: Exchange Info');
loadDryRunFilters([SYMBOL]);
const adj = adjustQuantity(SYMBOL, 0.123456789);
assert(adj.valid && adj.qty <= 0.123456789 && adj.qty > 0, `Qty ${adj.qty}`);
assert(adjustPrice(SYMBOL, 50123.456) > 0, 'Price rounded');
assert(floorToStep(0.12345, 0.001, 3) === 0.123, 'floorToStep');
assert(validateMinNotional(SYMBOL, 0.0001, 50000).valid === false, '$5 < min');
assert(validateMinNotional(SYMBOL, 0.001, 50000).valid === true, '$50 ≥ min');

// ============================================================
// Test 5: Executor
// ============================================================
console.log('\n📤 Test 5: Executor');
const executor = new OrderExecutor({ apiKey: 'k', apiSecret: 's', dryRun: true });
const or = await executor.execute(riskResult);
assert(or?.isDryRun === true && or?.status === 'FILLED', 'Dry-run filled');

// ============================================================
// Test 6: State Store
// ============================================================
console.log('\n💾 Test 6: State Store');
const store = new StateStore();
store.update({ portfolioBalance: 10000, dailyPnL: -250, killSwitch: false, dayDate: new Date().toISOString().split('T')[0] });
assert(store.state.portfolioBalance === 10000, 'Balance');
store.setActivePosition('BTCUSDT', { entryPrice: 50000, size: 0.1, side: 'LONG' });
assert(store.getActivePositions().has('BTCUSDT'), 'Position stored');
store.removeActivePosition('BTCUSDT');
store.reset();
assert(store.state.dailyPnL === 0, 'Reset OK');

// ============================================================
// Test 7: Notifications
// ============================================================
console.log('\n📬 Test 7: Notifications');
const notifier = new NotificationRouter({ botToken: 't', chatId: 'c', dryRun: true });
try { await notifier.sendAlert(AlertType.ORDER_FILLED, { symbol: SYMBOL, side: 'BUY', quantity: 0.001, avgPrice: 50150, orderId: 'DRY', isDryRun: true }); assert(true, 'OK'); } catch { assert(false, 'Err'); }

// ============================================================
// Test 8: WS Keepalive
// ============================================================
console.log('\n🔌 Test 8: WS Keepalive');
const ks2 = new SignalScanner({ symbols: [SYMBOL], interval: '5m', lookback: 5, volumeMultiplier: 2, rsiOverbought: 70, rsiOversold: 30 });
assert(ks2._wsBySymbol instanceof Map, 'Map tracked');
assert(ks2._pingIntervals instanceof Map, 'Pings tracked');

// ============================================================
// Test 9: ATR Trailing Stop
// ============================================================
console.log('\n📏 Test 9: Trailing Stop');
const atr = calcATR([{ high: 51000, low: 49000, close: 50500 }, { high: 51500, low: 49500, close: 50800 }, { high: 52000, low: 49800, close: 51200 }, { high: 52500, low: 50000, close: 51800 }, { high: 53000, low: 50500, close: 52200 }], 3);
assert(atr > 0, `ATR: ${atr.toFixed(2)}`);
const tsm = new TrailingStopManager({ atrMultiplier: 2.0, atrPeriod: 14 });
tsm.initStop(SYMBOL, 'LONG', 50000, 49000, 500);
assert(tsm.getStop(SYMBOL).currentStop === 49000, 'Initial stop');
tsm.update(SYMBOL, 51000, 500);
assert(tsm.getStop(SYMBOL).currentStop === 50000, 'Ratcheted to 50000');
tsm.update(SYMBOL, 50500, 500);
assert(tsm.getStop(SYMBOL).currentStop === 50000, 'Stays at 50000');
assert(tsm.update(SYMBOL, 49900, 500).triggered === true, 'Triggered');
assert(tsm.serialize()['BTCUSDT'] !== undefined, 'Serializable');

// ============================================================
// Test 10: MTF Filter
// ============================================================
console.log('\n📊 Test 10: MTF Filter');
const mtf = new MultiTimeframeFilter({ symbols: [SYMBOL], htfInterval: '1h', emaPeriod: 5 });
mtf.injectCloses(SYMBOL, [48000, 49000, 50000, 51000, 52000, 53000]);
assert(mtf.getTrend(SYMBOL) === 'BULLISH', 'Bullish');
assert(mtf.checkAlignment(SYMBOL, 'LONG_ENTRY').allowed === true, 'Long OK');
assert(mtf.checkAlignment(SYMBOL, 'SHORT_ENTRY').allowed === false, 'Short blocked');
mtf.injectCloses(SYMBOL, [53000, 52000, 51000, 50000, 49000, 48000]);
assert(mtf.getTrend(SYMBOL) === 'BEARISH', 'Bearish');
assert(mtf.checkAlignment(SYMBOL, 'LONG_ENTRY').allowed === false, 'Long blocked');

// ============================================================
// Test 11: Backtester
// ============================================================
console.log('\n🧪 Test 11: Backtester');
const { runBacktest } = await import('../src/backtester.mjs');
assert(typeof runBacktest === 'function', 'runBacktest importable');

// ============================================================
// Test 12: Rate Limiter
// ============================================================
console.log('\n⏱️ Test 12: Rate Limiter');
const rl = new RateLimiter({ maxWeight: 1200, maxOrders: 10, safetyMarginPct: 80 });
assert(rl.getDelay() === 0, 'No delay initially');
assert(rl.getCurrentWeight() === 0, 'Weight starts at 0');
rl.recordWeight(900);
assert(rl.getCurrentWeight() === 900, 'Weight recorded: 900');
assert(rl.getDelay() === 0, 'No delay at 900 (limit 960)');
rl.recordWeight(970);
const delay = rl.getDelay(1);
assert(delay > 0, `Delay needed at 970 weight: ${delay}ms`);
const status = rl.getStatus();
assert(status.throttled === true, 'Status: throttled');
for (let i = 0; i < 9; i++) rl.recordOrder();
assert(rl.getCurrentOrderRate() >= 8, `Order rate: ${rl.getCurrentOrderRate()}`);

// ============================================================
// Test 13: Slippage Tracker
// ============================================================
console.log('\n📉 Test 13: Slippage Tracker');
const st = new SlippageTracker();
const slip1 = st.record({ symbol: 'BTCUSDT', side: 'BUY', expectedPrice: 50000, actualPrice: 50010, quantity: 0.1 });
assert(slip1.slippageBps === 2, `BUY slippage: ${slip1.slippageBps} bps`);
assert(slip1.slippageDollar === 1, `BUY slippage: $${slip1.slippageDollar}`);
const slip2 = st.record({ symbol: 'BTCUSDT', side: 'SELL', expectedPrice: 50000, actualPrice: 49990, quantity: 0.1 });
assert(slip2.slippageBps === 2, `SELL slippage: ${slip2.slippageBps} bps`);
const slipStats = st.getStats();
assert(slipStats.count === 2, `Count: ${slipStats.count}`);
assert(slipStats.avgBps === 2, `Avg: ${slipStats.avgBps} bps`);
st.clear();
assert(st.getStats().count === 0, 'Cleared');

// ============================================================
// Test 14: Paper Trader
// ============================================================
console.log('\n📄 Test 14: Paper Trader');
const pt = new PaperTrader({ initialBalance: 10000 });
const ptOpen = pt.openPosition('BTCUSDT', 'LONG', 50000, 0.1);
assert(ptOpen !== null && ptOpen.isPaper === true, 'Paper open OK');
assert(pt.getPositions().has('BTCUSDT'), 'Position tracked');
const ptClose = pt.closePosition('BTCUSDT', 50100);
assert(ptClose !== null, 'Paper close OK');
assert(ptClose.pnl > 0, `Paper P&L positive: $${ptClose.pnl.toFixed(2)}`);
const ptSummary = pt.getSummary();
assert(ptSummary.totalTrades === 1, 'Trades recorded');
assert(ptSummary.openPositions === 0, 'No open positions');

// ============================================================
// Test 15: User Data Stream
// ============================================================
console.log('\n📡 Test 15: User Data Stream');
const uds = new UserDataStream({ apiKey: 'test-key' });
assert(uds._running === false, 'Not running');
let fillReceived = false;
uds.on('orderFilled', () => { fillReceived = true; });
// Simulate execution report
uds._handleEvent({
    e: 'executionReport', s: 'BTCUSDT', S: 'BUY', o: 'MARKET',
    X: 'FILLED', i: 123, c: 'test', x: 'TRADE',
    l: '0.1', L: '50000', z: '0.1', Z: '5000',
    n: '0.5', N: 'USDT', T: Date.now(), w: true,
});
assert(fillReceived, 'orderFilled event emitted');
let stopLossDetected = false;
uds.on('stopLossTriggered', () => { stopLossDetected = true; });
uds._handleEvent({
    e: 'executionReport', s: 'BTCUSDT', S: 'SELL', o: 'STOP_LOSS_LIMIT',
    X: 'FILLED', i: 456, c: 'sl', x: 'TRADE',
    l: '0.1', L: '49000', z: '0.1', Z: '4900',
    n: '0.5', N: 'USDT', T: Date.now(), w: true,
});
assert(stopLossDetected, 'Stop-loss trigger detected');

// ============================================================
// Test 16: Strategy Manager
// ============================================================
console.log('\n🔀 Test 16: Strategy Manager');
const sm = new StrategyManager();
class TestStrategy extends BaseStrategy {
    evaluate(symbol, candles) {
        if (candles.length > 0) {
            this.emitSignal({ type: SignalType.LONG_ENTRY, symbol, price: 50000, stopLoss: 49500, confidence: 0.8, volume: 100, avgVolume: 50, rsi: 55, timestamp: Date.now() });
        }
    }
}
const ts = new TestStrategy({ name: 'test-strategy', symbols: [SYMBOL] });
sm.register(ts);
let smSignal = null;
sm.on('signal', s => { smSignal = s; });
sm.evaluate(SYMBOL, [{ close: 50000 }]);
assert(smSignal !== null, 'Signal propagated through manager');
assert(smSignal?.strategy === 'test-strategy', `Strategy attributed: ${smSignal?.strategy}`);
assert(sm.getStatus().length === 1, 'Status shows 1 strategy');

// ============================================================
// Test 17: Mean-Reversion Strategy
// ============================================================
console.log('\n📈 Test 17: Mean-Reversion');
const mr = new MeanReversionStrategy({ symbols: [SYMBOL], bbPeriod: 5, rsiPeriod: 5, rsiOversold: 35, rsiOverbought: 65 });
let mrSignal = null;
mr.on('signal', s => { mrSignal = s; });
// Create candles with a strong downtrend hitting lower BB + oversold RSI
const mrCandles = [];
for (let i = 0; i < 20; i++) {
    mrCandles.push({ open: 50000 - i * 200, high: 50100 - i * 200, low: 49800 - i * 200, close: 49900 - i * 200, volume: 100, openTime: Date.now() - i * 300000, closeTime: Date.now() - (i - 1) * 300000, isFinal: true });
}
mrCandles.reverse(); // oldest first
mr.evaluate(SYMBOL, mrCandles);
assert(mr instanceof BaseStrategy, 'Extends BaseStrategy');
assert(typeof mr.evaluate === 'function', 'Has evaluate method');

// ============================================================
// Test 18: Grid Trading Strategy
// ============================================================
console.log('\n🔲 Test 18: Grid Trading');
const gt = new GridTradingStrategy({ symbols: [SYMBOL], gridLevels: 3, gridSpacingPct: 1.0, smaPeriod: 10 });
assert(gt instanceof BaseStrategy, 'Extends BaseStrategy');
let gtSignal = null;
gt.on('signal', s => { gtSignal = s; });
// Build candles for grid construction
const gtCandles = [];
for (let i = 0; i < 15; i++) {
    gtCandles.push({ open: 50000, high: 50100, low: 49900, close: 50000, volume: 100, openTime: Date.now() - i * 300000, closeTime: Date.now() - (i - 1) * 300000, isFinal: true });
}
gtCandles.reverse();
gt.evaluate(SYMBOL, gtCandles);
assert(gt._grids.has(SYMBOL), 'Grid built for symbol');
assert(gt._grids.get(SYMBOL).levels.length === 6, `Grid has 6 levels (3 buy + 3 sell)`);

// ============================================================
// Test 19: Portfolio Risk Manager
// ============================================================
console.log('\n💼 Test 19: Portfolio Risk');
const prm = new PortfolioRiskManager({ maxTotalExposurePct: 200, maxSingleAssetPct: 50, maxOpenPositions: 3 });

const positions = new Map();
positions.set('BTCUSDT', { symbol: 'BTCUSDT', side: 'LONG', entryPrice: 50000, size: 0.1 });
positions.set('ETHUSDT', { symbol: 'ETHUSDT', side: 'LONG', entryPrice: 3000, size: 1.0 });

// Should allow — total exposure still under 200%
const evalResult = prm.evaluate({ symbol: 'SOLUSDT', notionalValue: 1000, portfolioBalance: 10000, activePositions: positions });
assert(evalResult.allowed === true, `New position allowed: ${evalResult.reason}`);

// Should block — exceeds max positions
positions.set('SOLUSDT', { symbol: 'SOLUSDT', side: 'LONG', entryPrice: 100, size: 10 });
const evalResult2 = prm.evaluate({ symbol: 'AVAXUSDT', notionalValue: 500, portfolioBalance: 10000, activePositions: positions });
assert(evalResult2.allowed === false, `Blocked: ${evalResult2.reason}`);

// Test exposure report
const report = prm.getExposureReport(positions, new Map([['BTCUSDT', 50000], ['ETHUSDT', 3000], ['SOLUSDT', 100]]), 10000);
assert(report.totalNotional > 0, `Total notional: $${report.totalNotional.toFixed(2)}`);
assert(report.positions.length === 3, 'All positions reported');
assert(parseFloat(report.summary.totalExposurePct) > 0, `Exposure: ${report.summary.totalExposurePct}`);

// ============================================================
// Test 20: Metrics (import check)
// ============================================================
console.log('\n📊 Test 20: Metrics');
const { metrics } = await import('../src/metrics.mjs');
assert(typeof metrics.signalsTotal.inc === 'function', 'Counter has inc()');
assert(typeof metrics.portfolioBalance.set === 'function', 'Gauge has set()');
assert(typeof metrics.orderLatency.observe === 'function', 'Histogram has observe()');
metrics.signalsTotal.inc({ symbol: 'BTCUSDT' });
metrics.portfolioBalance.set({}, 10000);
metrics.orderLatency.observe(0.05);
const serialized = metrics.signalsTotal.serialize();
assert(serialized.includes('bot_signals_total'), 'Prometheus format');

// ============================================================
// Test 21: Database (import check)
// ============================================================
console.log('\n🗄️ Test 21: Database');
const { initDatabase, recordTradeOpen, recordSignal, isUsingSqlite } = await import('../src/database.mjs');
assert(typeof initDatabase === 'function', 'initDatabase importable');
assert(typeof recordTradeOpen === 'function', 'recordTradeOpen importable');
assert(typeof recordSignal === 'function', 'recordSignal importable');

// ============================================================
// Test 22: Strategy Optimizer
// ============================================================
console.log('\n🔧 Test 22: Strategy Optimizer');
const { generateCombinations, compositeScore, calculateRobustness } = await import('../src/optimizer.mjs');
assert(typeof generateCombinations === 'function', 'generateCombinations importable');

// Test combination generation
const combos = generateCombinations({ a: [1, 2], b: [10, 20, 30] });
assert(combos.length === 6, `2×3 = 6 combinations (got: ${combos.length})`);
assert(combos[0].a === 1 && combos[0].b === 10, 'First combo: {a:1, b:10}');
assert(combos[5].a === 2 && combos[5].b === 30, 'Last combo: {a:2, b:30}');

// Test composite score
const goodSummary = { sharpeRatio: '2.5', profitFactor: '3.0', maxDrawdown: '5%', returnPct: '15%', totalTrades: 20 };
const badSummary = { sharpeRatio: '-1.0', profitFactor: '0.5', maxDrawdown: '25%', returnPct: '-10%', totalTrades: 20 };
const goodScore = compositeScore(goodSummary);
const badScore = compositeScore(badSummary);
assert(goodScore > badScore, `Good score ${goodScore.toFixed(2)} > bad score ${badScore.toFixed(2)}`);
assert(goodScore > 0, `Good summary has positive score (${goodScore.toFixed(2)})`);

// Test trade count penalty
const fewTrades = { ...goodSummary, totalTrades: 2 };
const fewScore = compositeScore(fewTrades);
assert(fewScore < goodScore, `Few trades penalized: ${fewScore.toFixed(2)} < ${goodScore.toFixed(2)}`);

// Test robustness calculation
const isGood = { sharpeRatio: '2.0', profitFactor: '2.5', returnPct: '10%', totalTrades: 15 };
const oosGood = { sharpeRatio: '1.8', profitFactor: '2.2', returnPct: '8%', totalTrades: 10 };
const oosCollapsed = { sharpeRatio: '-0.5', profitFactor: '0.3', returnPct: '-5%', totalTrades: 8 };
const robustGood = calculateRobustness(isGood, oosGood);
const robustBad = calculateRobustness(isGood, oosCollapsed);
assert(robustGood > robustBad, `Robust OOS ${robustGood.toFixed(2)} > collapsed OOS ${robustBad.toFixed(2)}`);

// ============================================================
// Test 23: Session Filter & Auto-Flatten
// ============================================================
console.log('\n⏰ Test 23: Session Filter & Auto-Flatten');
import { SessionFilter } from '../src/session-filter.mjs';

const sf = new SessionFilter({
    sessions: [
        { name: 'Morning', startHour: 7, startMin: 0, endHour: 9, endMin: 0 },
        { name: 'Afternoon', startHour: 13, startMin: 0, endHour: 17, endMin: 0 },
    ],
    flattenHour: 22,
    flattenMin: 0,
});

// Inside session (08:30 UTC)
const insideTime = new Date('2026-03-10T08:30:00Z');
const insideResult = sf.isSessionActive(insideTime);
assert(insideResult.allowed === true, `Inside session at 08:30 UTC: ${insideResult.currentSession}`);

// Outside session (10:00 UTC)
const outsideTime = new Date('2026-03-10T10:00:00Z');
const outsideResult = sf.isSessionActive(outsideTime);
assert(outsideResult.allowed === false, 'Outside session at 10:00 UTC');
assert(outsideResult.nextSession !== null, `Next session: ${outsideResult.nextSession}`);
assert(outsideResult.minutesUntilNext > 0, `Minutes until next: ${outsideResult.minutesUntilNext}`);

// Entry signal blocked outside session
const entryCheck = sf.checkEntry('LONG_ENTRY', outsideTime);
assert(entryCheck.allowed === false, 'LONG_ENTRY blocked outside session');

// Exit signal always allowed
const exitCheck = sf.checkEntry('LONG_EXIT', outsideTime);
assert(exitCheck.allowed === true, 'EXIT always allowed');

// Entry signal allowed inside session
const entryInsideCheck = sf.checkEntry('LONG_ENTRY', insideTime);
assert(entryInsideCheck.allowed === true, 'LONG_ENTRY allowed inside session');

// Flatten time detection
const flattenTime = new Date('2026-03-10T22:00:00Z');
assert(sf.isFlattenTime(flattenTime) === true, 'Flatten time detected at 22:00 UTC');
const notFlattenTime = new Date('2026-03-10T21:59:00Z');
assert(sf.isFlattenTime(notFlattenTime) === false, 'Not flatten time at 21:59 UTC');

// Flatten event emission
let flattenFired = false;
sf.on('flatten', () => { flattenFired = true; });
sf.emit('flatten', { timestamp: new Date(), reason: 'test' });
assert(flattenFired, 'Flatten event fires');

// Disabled filter allows everything
const sfDisabled = new SessionFilter({ enabled: false });
const disabledCheck = sfDisabled.isSessionActive(outsideTime);
assert(disabledCheck.allowed === true, 'Disabled filter allows all');

// Schedule display
const schedule = sf.getSchedule();
assert(schedule.length === 3, `Schedule has 3 lines (2 sessions + flatten): ${schedule.length}`);

// ============================================================
// Test 24: Regime Detector
// ============================================================
console.log('\n📊 Test 24: Regime Detector');
import { RegimeDetector, calcADX, calcBBWidth, calcChoppiness } from '../src/regime-detector.mjs';

// Generate trending candles (clear uptrend)
const trendCandles = [];
for (let i = 0; i < 40; i++) {
    trendCandles.push({ high: 50000 + i * 200 + 100, low: 50000 + i * 200 - 100, close: 50000 + i * 200, volume: 100 });
}

const adxResult = calcADX(trendCandles, 14);
assert(adxResult.adx >= 0, `ADX calculated: ${adxResult.adx.toFixed(1)}`);
assert(adxResult.plusDI >= 0, `+DI: ${adxResult.plusDI.toFixed(1)}`);

const bbResult = calcBBWidth(trendCandles.map(c => c.close), 20);
assert(bbResult.bbWidth >= 0, `BB width: ${bbResult.bbWidth.toFixed(2)}%`);

const chop = calcChoppiness(trendCandles, 14);
assert(chop >= 0 && chop <= 100, `Choppiness: ${chop.toFixed(1)}`);

const rd = new RegimeDetector();
const regime = rd.detect('BTCUSDT', trendCandles);
assert(['TRENDING_UP', 'TRENDING_DOWN', 'RANGING', 'VOLATILE'].includes(regime.regime), `Regime: ${regime.regime}`);
assert(regime.strategyWeights !== undefined, 'Strategy weights provided');

// Ranging candles (sideways)
const rangeCandles = [];
for (let i = 0; i < 40; i++) {
    rangeCandles.push({ high: 50100 + (i % 3) * 20, low: 49900 - (i % 3) * 20, close: 50000 + (i % 2 === 0 ? 30 : -30), volume: 100 });
}
const rangeRegime = rd.detect('ETHUSDT', rangeCandles);
assert(rangeRegime.regime !== undefined, `Range regime: ${rangeRegime.regime}`);

// Signal check
const sigCheck = rd.checkSignal('BTCUSDT', 'LONG_ENTRY', 'breakout');
assert(sigCheck.allowed !== undefined, `Signal check: ${sigCheck.reason}`);

// ============================================================
// Test 25: Kelly Criterion Sizer
// ============================================================
console.log('\n📐 Test 25: Kelly Criterion');
import { kellyFraction, KellySizer } from '../src/kelly-sizer.mjs';

// Perfect edge: 60% win rate, 2:1 reward/risk
const k1 = kellyFraction(0.6, 200, 100);
assert(k1 > 0 && k1 <= 1, `Kelly 60%/2:1 = ${(k1 * 100).toFixed(1)}%`);

// Coin flip: 50% win rate, 1:1 → Kelly = 0
const k2 = kellyFraction(0.5, 100, 100);
assert(k2 === 0, `Kelly 50%/1:1 = 0 (no edge)`);

// Negative edge: 40% win rate, 1:1 → Kelly = 0 (don't bet)
const k3 = kellyFraction(0.4, 100, 100);
assert(k3 === 0, `Kelly 40% = 0 (neg edge)`);

const ks = new KellySizer({ fraction: 0.5, minTradesReq: 5 });
// Not enough trades — should return base
const r1 = ks.getOptimalRisk(1.5);
assert(r1.riskPct === 1.5, `Base risk before min trades: ${r1.riskPct}%`);
assert(r1.source.includes('base'), `Source: ${r1.source}`);

// Add winning trades
for (let i = 0; i < 6; i++) ks.recordTrade(i % 3 === 0 ? -50 : 150);
const r2 = ks.getOptimalRisk(1.5);
assert(r2.riskPct >= 0.5 && r2.riskPct <= 3, `Kelly risk: ${r2.riskPct}%`);
assert(r2.stats.trades >= 5, `Trades tracked: ${r2.stats.trades}`);

// ============================================================
// Test 26: Order Book Signals
// ============================================================
console.log('\n📖 Test 26: Order Book Signals');
import { OrderBookAnalyzer } from '../src/orderbook-signals.mjs';

const oba = new OrderBookAnalyzer({ depthLevels: 5, imbalanceThreshold: 1.5 });

// Strong buy pressure (lots of bids)
const bullishDepth = {
    bids: [['50000', '5'], ['49990', '4'], ['49980', '3'], ['49970', '6'], ['49960', '4']],
    asks: [['50010', '1'], ['50020', '1'], ['50030', '1'], ['50040', '1'], ['50050', '1']],
};
const obSig = oba.analyze('BTCUSDT', bullishDepth, 50005);
assert(obSig.bidAskImbalance > 1, `Bid/ask imbalance: ${obSig.bidAskImbalance}`);
assert(obSig.bias === 'BULLISH', `Bias: ${obSig.bias}`);
assert(obSig.spreadBps >= 0, `Spread: ${obSig.spreadBps} bps`);

// Confirm long signal with bullish book
const confirm = oba.confirmSignal('BTCUSDT', 'LONG_ENTRY');
assert(confirm.confirmed === true, `Confirmed LONG: ${confirm.reason}`);
assert(confirm.boost >= 1.0, `Boost: ${confirm.boost}`);

// Confirm short signal against bullish book
const deny = oba.confirmSignal('BTCUSDT', 'SHORT_ENTRY');
assert(deny.confirmed === false, `Denied SHORT: ${deny.reason}`);

// VWAP tracking
oba.feedTrade('BTCUSDT', 50000, 10);
oba.feedTrade('BTCUSDT', 50100, 5);
oba.feedTrade('BTCUSDT', 49900, 8);
oba.feedTrade('BTCUSDT', 50050, 12);
oba.feedTrade('BTCUSDT', 50010, 7);
const obSig2 = oba.analyze('BTCUSDT', bullishDepth, 50005);
assert(obSig2.vwapDeviation !== undefined, `VWAP deviation: ${obSig2.vwapDeviation} bps`);

// ============================================================
// Test 27: Limit Executor
// ============================================================
console.log('\n💱 Test 27: Limit Executor');
import { calcLimitPrice, icebergSplit, LimitExecutor } from '../src/limit-executor.mjs';

// Limit price calculation
const buyLimit = calcLimitPrice(50000, 'BUY', 3);
assert(buyLimit > 50000, `BUY limit > market: ${buyLimit}`);
const sellLimit = calcLimitPrice(50000, 'SELL', 3);
assert(sellLimit < 50000, `SELL limit < market: ${sellLimit}`);

// Iceberg splitting
const chunks1 = icebergSplit(1.0, 0.3);
assert(chunks1.length === 4, `1.0/0.3 = 4 chunks (got ${chunks1.length})`);
const totalQty = chunks1.reduce((s, c) => s + c, 0);
assert(Math.abs(totalQty - 1.0) < 0.0001, `Total qty preserved: ${totalQty}`);

const chunks2 = icebergSplit(0.1, 0.5);
assert(chunks2.length === 1, `Small order = 1 chunk`);

const chunks3 = icebergSplit(0, 0.5);
assert(chunks3.length === 0, `Zero qty = 0 chunks`);

// LimitExecutor in dry-run
const le = new LimitExecutor({ executor, dryRun: true });
assert(le.stats.totalOrders === 0, 'Stats initialized');

// ============================================================
// Test 28: ML Signal Filter
// ============================================================
console.log('\n🧠 Test 28: ML Signal Filter');
import { GradientBoostedClassifier, MLSignalFilter } from '../src/ml-filter.mjs';

// Test classifier directly
const clf = new GradientBoostedClassifier(5, 0.1);
const trainX = [];
const trainY = [];
// Create clear pattern: high RSI + high volume = positive
for (let i = 0; i < 50; i++) {
    const rsi = 30 + Math.random() * 40;
    const vol = 0.5 + Math.random() * 3;
    trainX.push([rsi, vol, 0.5, 1, 1, 0.5, 0.7]);
    trainY.push(rsi > 50 && vol > 1.5 ? 1 : -1);
}
clf.train(trainX, trainY);
assert(clf.isTrained === true, 'Classifier trained');
assert(clf.stumps.length > 0, `Stumps: ${clf.stumps.length}`);

const prob = clf.predictProbability([65, 2.5, 0.5, 1, 1, 0.5, 0.7]);
assert(prob >= 0 && prob <= 1, `Probability: ${prob.toFixed(3)}`);

// Serialization roundtrip
const mlSerialized = clf.serialize();
const mlRestored = GradientBoostedClassifier.restore(mlSerialized);
assert(mlRestored.isTrained === true, 'Restored model is trained');
assert(mlRestored.stumps.length === clf.stumps.length, 'Stumps preserved');

// MLSignalFilter
const mlf = new MLSignalFilter({ minTrainingSamples: 5, minScore: 0.4 });
const testSignal = { symbol: 'BTCUSDT', rsi: 55, volume: 200, avgVolume: 100, confidence: 0.8, timestamp: Date.now() };
const mlResult = mlf.score(testSignal, { regime: 'TRENDING_UP' });
assert(mlResult.allowed === true, `ML pass-through (collecting data): ${mlResult.reason}`);

// Feed outcomes
for (let i = 0; i < 10; i++) {
    const sig = { symbol: 'BTCUSDT', rsi: 40 + i * 3, volume: 100 + i * 20, avgVolume: 100, confidence: 0.6, timestamp: Date.now() - i * 1000 };
    mlf.score(sig, {});
    mlf.recordOutcome(`BTCUSDT-${sig.timestamp}`, i % 3 === 0 ? -50 : 100);
}
const mlStats = mlf.getStats();
assert(mlStats.trainingSamples > 0, `Training samples: ${mlStats.trainingSamples}`);

// ============================================================
// Test 29: Circuit Breaker
// ============================================================
console.log('\n⚡ Test 29: Circuit Breaker');
import { CircuitBreaker } from '../src/circuit-breaker.mjs';

const cb = new CircuitBreaker({ failureThreshold: 3, cooldownMs: 100, successThreshold: 2, name: 'test' });
assert(cb.state === 'CLOSED', 'Starts CLOSED');
assert(cb.canExecute().allowed === true, 'Allowed when CLOSED');

// Record failures to trip
cb.recordFailure('err1');
cb.recordFailure('err2');
assert(cb.state === 'CLOSED', 'Still CLOSED at 2 failures');
cb.recordFailure('err3');
assert(cb.state === 'OPEN', 'OPEN at 3 failures');
assert(cb.canExecute().allowed === false, 'Blocked when OPEN');

// Wait for cooldown
await new Promise(r => setTimeout(r, 150));
const halfOpen = cb.canExecute();
assert(halfOpen.allowed === true, 'Allowed after cooldown (HALF_OPEN)');
assert(cb.state === 'HALF_OPEN', 'State is HALF_OPEN');

// Probe success → close
cb.recordSuccess();
assert(cb.state === 'HALF_OPEN', 'Still HALF_OPEN after 1 success');
cb.recordSuccess();
assert(cb.state === 'CLOSED', 'CLOSED after 2 successes');

// Test execute() wrapper
const result = await cb.execute(() => Promise.resolve(42));
assert(result === 42, 'execute() returns result');

// Test execute() failure tracking
try { await cb.execute(() => Promise.reject(new Error('fail'))); } catch { }
try { await cb.execute(() => Promise.reject(new Error('fail'))); } catch { }
try { await cb.execute(() => Promise.reject(new Error('fail'))); } catch { }
assert(cb.state === 'OPEN', 'OPEN after 3 execute() failures');

// Status report
const cbStatus = cb.getStatus();
assert(cbStatus.state === 'OPEN', 'Status reports OPEN');
assert(cbStatus.totalTrips >= 1, `Total trips: ${cbStatus.totalTrips}`);

// Manual reset
cb.reset();
assert(cb.state === 'CLOSED', 'Manual reset to CLOSED');

// ============================================================
// Summary
// ============================================================
console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
console.log(`  Results: ${passed} passed, ${failed} failed`);
console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
process.exit(failed > 0 ? 1 : 0);
