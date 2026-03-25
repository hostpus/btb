// ============================================================
// backtester.mjs — Historical backtesting engine
// Replays candle history through the Signal Scanner + Risk
// Firewall pipeline, simulates fills with slippage, and
// generates a comprehensive performance report.
//
// Usage: node src/backtester.mjs [data/history/BTCUSDT_5m_30d.json]
// ============================================================

import { readFileSync, existsSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

import { SignalScanner } from '../skills/signal-scanner/scripts/scanner.mjs';
import { RiskFirewall } from '../skills/risk-firewall/scripts/firewall.mjs';
import { RiskDecision } from './constants.mjs';
import { calcATR, TrailingStopManager } from './trailing-stop.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

// ============================================================
// Configuration
// ============================================================

const DEFAULT_CONFIG = {
    initialBalance: 10000,
    riskPerTradePct: 1.5,
    maxDailyDrawdownPct: 5,
    breakoutLookback: 20,
    volumeMultiplier: 2.0,
    rsiOverbought: 70,
    rsiOversold: 30,
    atrMultiplier: 2.0,
    atrPeriod: 14,
    slippageBps: 5,
    commissionBps: 10,
    quiet: false,          // suppress console output (for optimizer)
};

/**
 * @typedef {Object} BacktestTrade
 * @property {string}  symbol
 * @property {string}  side
 * @property {number}  entryPrice
 * @property {number}  exitPrice
 * @property {number}  size
 * @property {number}  pnl
 * @property {number}  pnlPct
 * @property {number}  entryTime
 * @property {number}  exitTime
 * @property {string}  exitReason
 * @property {number}  commission
 */

/**
 * Run a backtest on historical candle data.
 * @param {string} dataPath - Path to the candle JSON file
 * @param {object} [config] - Override config
 */
export async function runBacktest(dataPath, config = {}) {
    const cfg = { ...DEFAULT_CONFIG, ...config };

    // --- Load data ---
    if (!existsSync(dataPath)) {
        console.error(`❌ File not found: ${dataPath}`);
        process.exit(1);
    }

    const candles = JSON.parse(readFileSync(dataPath, 'utf-8'));
    const symbol = extractSymbol(dataPath);

    if (!cfg.quiet) {
        console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
        console.log(`  BACKTEST: ${symbol} | ${candles.length} candles`);
        console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
        console.log(`  Initial Balance : $${cfg.initialBalance}`);
        console.log(`  Risk/Trade      : ${cfg.riskPerTradePct}%`);
        console.log(`  Lookback        : ${cfg.breakoutLookback}`);
        console.log(`  Volume Mult     : ${cfg.volumeMultiplier}×`);
        console.log(`  Slippage        : ${cfg.slippageBps} bps`);
        console.log(`  Commission      : ${cfg.commissionBps} bps`);
        console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');
    }

    // --- Initialize modules ---
    const scanner = new SignalScanner({
        symbols: [symbol],
        interval: '5m',
        lookback: cfg.breakoutLookback,
        volumeMultiplier: cfg.volumeMultiplier,
        rsiOverbought: cfg.rsiOverbought,
        rsiOversold: cfg.rsiOversold,
    });

    const firewall = new RiskFirewall({
        riskPerTradePct: cfg.riskPerTradePct,
        maxDailyDrawdownPct: cfg.maxDailyDrawdownPct,
        portfolioBalance: cfg.initialBalance,
    });

    const trailingStop = new TrailingStopManager({
        atrMultiplier: cfg.atrMultiplier,
        atrPeriod: cfg.atrPeriod,
    });

    // --- State ---
    /** @type {BacktestTrade[]} */
    const trades = [];
    /** @type {{ side: string, entryPrice: number, size: number, entryTime: number } | null} */
    let openPosition = null;
    let balance = cfg.initialBalance;
    let peakBalance = balance;
    let maxDrawdown = 0;
    const equityCurve = [{ time: candles[0]?.openTime, balance }];

    // Collect signals
    const signalQueue = [];
    scanner.on('signal', (sig) => signalQueue.push(sig));

    // --- Replay candles ---
    for (let i = 0; i < candles.length; i++) {
        const candle = candles[i];

        // Clear signal queue for this candle
        signalQueue.length = 0;

        // Feed candle to scanner
        scanner.injectCandle(symbol, candle);

        // --- Check trailing stop on open position ---
        if (openPosition) {
            const recentCandles = candles.slice(Math.max(0, i - cfg.atrPeriod - 1), i + 1);
            const atr = calcATR(recentCandles, cfg.atrPeriod);

            const tsResult = trailingStop.update(symbol, candle.close, atr);
            if (tsResult?.triggered) {
                // Close position at trailing stop price
                const exitPrice = applySlippage(tsResult.newStop, openPosition.side === 'LONG' ? 'SELL' : 'BUY', cfg.slippageBps);
                const pnl = calcPnL(openPosition, exitPrice, cfg.commissionBps);
                balance += pnl;
                firewall.recordPnL(pnl, symbol);

                trades.push({
                    symbol, side: openPosition.side,
                    entryPrice: openPosition.entryPrice, exitPrice,
                    size: openPosition.size, pnl,
                    pnlPct: (pnl / (openPosition.entryPrice * openPosition.size)) * 100,
                    entryTime: openPosition.entryTime, exitTime: candle.closeTime,
                    exitReason: 'TRAILING_STOP',
                    commission: calcCommission(openPosition.size, openPosition.entryPrice, exitPrice, cfg.commissionBps),
                });

                trailingStop.removeStop(symbol);
                openPosition = null;
            }
        }

        // --- Process signals ---
        for (const signal of signalQueue) {
            // Handle EXIT signals
            if (signal.type.includes('EXIT') && openPosition) {
                const exitSide = openPosition.side === 'LONG' ? 'SELL' : 'BUY';
                const exitPrice = applySlippage(signal.price, exitSide, cfg.slippageBps);
                const pnl = calcPnL(openPosition, exitPrice, cfg.commissionBps);
                balance += pnl;
                firewall.recordPnL(pnl, symbol);

                trades.push({
                    symbol, side: openPosition.side,
                    entryPrice: openPosition.entryPrice, exitPrice,
                    size: openPosition.size, pnl,
                    pnlPct: (pnl / (openPosition.entryPrice * openPosition.size)) * 100,
                    entryTime: openPosition.entryTime, exitTime: candle.closeTime,
                    exitReason: 'RSI_EXIT',
                    commission: calcCommission(openPosition.size, openPosition.entryPrice, exitPrice, cfg.commissionBps),
                });

                trailingStop.removeStop(symbol);
                openPosition = null;
                continue;
            }

            // Handle ENTRY signals
            if (signal.type.includes('ENTRY') && !openPosition && !firewall.isKilled) {
                firewall.updateBalance(balance);
                const riskResult = firewall.evaluate(signal);
                if (riskResult.decision !== RiskDecision.APPROVED) continue;

                const entrySide = signal.type === 'LONG_ENTRY' ? 'BUY' : 'SELL';
                const entryPrice = applySlippage(signal.price, entrySide, cfg.slippageBps);

                openPosition = {
                    side: signal.type.includes('LONG') ? 'LONG' : 'SHORT',
                    entryPrice,
                    size: riskResult.adjustedPositionSize,
                    entryTime: candle.closeTime,
                };

                // Initialize trailing stop
                const recentCandles = candles.slice(Math.max(0, i - cfg.atrPeriod - 1), i + 1);
                const atr = calcATR(recentCandles, cfg.atrPeriod);
                trailingStop.initStop(symbol, openPosition.side, entryPrice, riskResult.stopLossPrice, atr);
            }
        }

        // Track equity
        if (i % 10 === 0 || i === candles.length - 1) {
            let unrealized = 0;
            if (openPosition) {
                unrealized = openPosition.side === 'LONG'
                    ? (candle.close - openPosition.entryPrice) * openPosition.size
                    : (openPosition.entryPrice - candle.close) * openPosition.size;
            }
            const equity = balance + unrealized;
            equityCurve.push({ time: candle.closeTime, balance: equity });

            if (equity > peakBalance) peakBalance = equity;
            const dd = (peakBalance - equity) / peakBalance * 100;
            if (dd > maxDrawdown) maxDrawdown = dd;
        }
    }

    // --- Close any remaining position at last price ---
    if (openPosition) {
        const lastCandle = candles[candles.length - 1];
        const exitPrice = lastCandle.close;
        const pnl = calcPnL(openPosition, exitPrice, cfg.commissionBps);
        balance += pnl;
        trades.push({
            symbol, side: openPosition.side,
            entryPrice: openPosition.entryPrice, exitPrice,
            size: openPosition.size, pnl,
            pnlPct: (pnl / (openPosition.entryPrice * openPosition.size)) * 100,
            entryTime: openPosition.entryTime, exitTime: lastCandle.closeTime,
            exitReason: 'END_OF_DATA',
            commission: calcCommission(openPosition.size, openPosition.entryPrice, exitPrice, cfg.commissionBps),
        });
    }

    // --- Generate report ---
    return generateReport(trades, equityCurve, cfg, symbol, candles.length, maxDrawdown, balance);
}

// ============================================================
// Helpers
// ============================================================

function applySlippage(price, side, slippageBps) {
    const slippage = price * (slippageBps / 10000);
    return side === 'BUY' ? price + slippage : price - slippage;
}

function calcCommission(size, entryPrice, exitPrice, commissionBps) {
    const entryComm = size * entryPrice * (commissionBps / 10000);
    const exitComm = size * exitPrice * (commissionBps / 10000);
    return entryComm + exitComm;
}

function calcPnL(position, exitPrice, commissionBps) {
    const gross = position.side === 'LONG'
        ? (exitPrice - position.entryPrice) * position.size
        : (position.entryPrice - exitPrice) * position.size;
    const commission = calcCommission(position.size, position.entryPrice, exitPrice, commissionBps);
    return gross - commission;
}

function extractSymbol(path) {
    const filename = path.split(/[\\/]/).pop();
    const match = filename.match(/^([A-Z]+USDT)/);
    return match ? match[1] : 'BTCUSDT';
}

function generateReport(trades, equityCurve, cfg, symbol, candleCount, maxDrawdown, finalBalance) {
    const wins = trades.filter(t => t.pnl > 0);
    const losses = trades.filter(t => t.pnl <= 0);
    const totalPnL = trades.reduce((s, t) => s + t.pnl, 0);
    const grossProfit = wins.reduce((s, t) => s + t.pnl, 0);
    const grossLoss = Math.abs(losses.reduce((s, t) => s + t.pnl, 0));
    const totalCommission = trades.reduce((s, t) => s + t.commission, 0);

    // Profit factor
    const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? Infinity : 0;

    // Win rate
    const winRate = trades.length > 0 ? wins.length / trades.length : 0;

    // Average win/loss
    const avgWin = wins.length > 0 ? grossProfit / wins.length : 0;
    const avgLoss = losses.length > 0 ? grossLoss / losses.length : 0;

    // Sharpe ratio (simplified: daily returns)
    const returns = [];
    for (let i = 1; i < equityCurve.length; i++) {
        const ret = (equityCurve[i].balance - equityCurve[i - 1].balance) / equityCurve[i - 1].balance;
        returns.push(ret);
    }
    const meanReturn = returns.length > 0 ? returns.reduce((a, b) => a + b, 0) / returns.length : 0;
    const stdReturn = returns.length > 1
        ? Math.sqrt(returns.reduce((s, r) => s + (r - meanReturn) ** 2, 0) / (returns.length - 1))
        : 0;
    const sharpe = stdReturn > 0 ? (meanReturn / stdReturn) * Math.sqrt(252) : 0; // annualized

    // Exit reason breakdown
    const exitReasons = {};
    for (const t of trades) {
        exitReasons[t.exitReason] = (exitReasons[t.exitReason] || 0) + 1;
    }

    // Best/worst trades
    const sortedByPnl = [...trades].sort((a, b) => b.pnl - a.pnl);
    const bestTrade = sortedByPnl[0];
    const worstTrade = sortedByPnl[sortedByPnl.length - 1];

    // Consecutive wins/losses
    let maxConsecWins = 0, maxConsecLosses = 0, consecWins = 0, consecLosses = 0;
    for (const t of trades) {
        if (t.pnl > 0) { consecWins++; consecLosses = 0; }
        else { consecLosses++; consecWins = 0; }
        maxConsecWins = Math.max(maxConsecWins, consecWins);
        maxConsecLosses = Math.max(maxConsecLosses, consecLosses);
    }

    const report = {
        symbol,
        candleCount,
        config: cfg,
        summary: {
            totalTrades: trades.length,
            wins: wins.length,
            losses: losses.length,
            winRate: (winRate * 100).toFixed(1) + '%',
            totalPnL: totalPnL.toFixed(2),
            grossProfit: grossProfit.toFixed(2),
            grossLoss: grossLoss.toFixed(2),
            profitFactor: profitFactor === Infinity ? '∞' : profitFactor.toFixed(2),
            totalCommission: totalCommission.toFixed(2),
            finalBalance: finalBalance.toFixed(2),
            returnPct: ((finalBalance - cfg.initialBalance) / cfg.initialBalance * 100).toFixed(2) + '%',
            maxDrawdown: maxDrawdown.toFixed(2) + '%',
            sharpeRatio: sharpe.toFixed(2),
            avgWin: avgWin.toFixed(2),
            avgLoss: avgLoss.toFixed(2),
            avgWinLossRatio: avgLoss > 0 ? (avgWin / avgLoss).toFixed(2) : 'N/A',
            maxConsecWins,
            maxConsecLosses,
        },
        exitReasons,
        bestTrade: bestTrade ? { symbol: bestTrade.symbol, pnl: bestTrade.pnl.toFixed(2), pnlPct: bestTrade.pnlPct.toFixed(2) + '%', exitReason: bestTrade.exitReason } : null,
        worstTrade: worstTrade ? { symbol: worstTrade.symbol, pnl: worstTrade.pnl.toFixed(2), pnlPct: worstTrade.pnlPct.toFixed(2) + '%', exitReason: worstTrade.exitReason } : null,
        trades,
        equityCurve,
    };

    if (!cfg.quiet) {
        // --- Print report ---
        console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
        console.log('  BACKTEST RESULTS');
        console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
        console.log(`  Total Trades     : ${report.summary.totalTrades}`);
        console.log(`  Win Rate         : ${report.summary.winRate} (${wins.length}W / ${losses.length}L)`);
        console.log(`  Net P&L          : $${report.summary.totalPnL}`);
        console.log(`  Return           : ${report.summary.returnPct}`);
        console.log(`  Profit Factor    : ${report.summary.profitFactor}`);
        console.log(`  Sharpe Ratio     : ${report.summary.sharpeRatio}`);
        console.log(`  Max Drawdown     : ${report.summary.maxDrawdown}`);
        console.log(`  Avg Win          : $${report.summary.avgWin}`);
        console.log(`  Avg Loss         : $${report.summary.avgLoss}`);
        console.log(`  Win/Loss Ratio   : ${report.summary.avgWinLossRatio}`);
        console.log(`  Max Consec Wins  : ${maxConsecWins}`);
        console.log(`  Max Consec Losses: ${maxConsecLosses}`);
        console.log(`  Total Commission : $${report.summary.totalCommission}`);
        console.log(`  Final Balance    : $${report.summary.finalBalance}`);
        console.log(`  Exit Reasons     :`, exitReasons);
        if (bestTrade) console.log(`  Best Trade       : $${report.bestTrade.pnl} (${report.bestTrade.pnlPct})`);
        if (worstTrade) console.log(`  Worst Trade      : $${report.worstTrade.pnl} (${report.worstTrade.pnlPct})`);
        console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');
    }

    return report;
}

// --- CLI ---
if (process.argv[1]?.endsWith('backtester.mjs')) {
    const dataPath = process.argv[2] || resolve(__dirname, '..', 'data', 'history', 'BTCUSDT_5m_30d.json');
    const report = await runBacktest(dataPath);

    // Save report
    const reportPath = dataPath.replace('.json', '_report.json');
    const { writeFileSync } = await import('fs');
    writeFileSync(reportPath, JSON.stringify(report, null, 2));
    console.log(`📄 Full report saved to ${reportPath}`);
}
