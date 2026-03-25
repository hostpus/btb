// ============================================================
// optimizer.mjs — Strategy Parameter Optimization Engine
// Grid-search over parameter space with walk-forward validation:
//   1. Define parameter ranges
//   2. Generate all combinations (cartesian product)
//   3. Split data into in-sample (70%) / out-of-sample (30%)
//   4. Backtest each combination on in-sample data
//   5. Validate top candidates on out-of-sample data
//   6. Rank by composite score (Sharpe + profit factor − drawdown)
//   7. Generate detailed report
//
// Usage:
//   node src/optimizer.mjs data/history/BTCUSDT_5m_30d.json
//   node src/optimizer.mjs data/history/BTCUSDT_5m_30d.json --fast
// ============================================================

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { resolve, dirname, basename } from 'path';
import { fileURLToPath } from 'url';
import { runBacktest } from './backtester.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

// ============================================================
// Default Parameter Search Space
// ============================================================

const DEFAULT_SEARCH_SPACE = {
    breakoutLookback: [10, 15, 20, 30, 40],
    volumeMultiplier: [1.5, 2.0, 2.5, 3.0],
    atrMultiplier: [1.5, 2.0, 2.5, 3.0],
    atrPeriod: [10, 14, 20],
    riskPerTradePct: [1.0, 1.5, 2.0],
    rsiOverbought: [65, 70, 75],
    rsiOversold: [25, 30, 35],
};

// Reduced search space for --fast mode
const FAST_SEARCH_SPACE = {
    breakoutLookback: [15, 20, 30],
    volumeMultiplier: [1.5, 2.0, 3.0],
    atrMultiplier: [1.5, 2.0, 3.0],
    atrPeriod: [14],
    riskPerTradePct: [1.5],
    rsiOverbought: [70],
    rsiOversold: [30],
};

// ============================================================
// Core Engine
// ============================================================

/**
 * Generate cartesian product of parameter ranges.
 * @param {Object<string, number[]>} searchSpace
 * @returns {Object[]} Array of config objects
 */
function generateCombinations(searchSpace) {
    const keys = Object.keys(searchSpace);
    const combinations = [];

    function recurse(index, current) {
        if (index === keys.length) {
            combinations.push({ ...current });
            return;
        }
        const key = keys[index];
        for (const value of searchSpace[key]) {
            current[key] = value;
            recurse(index + 1, current);
        }
    }

    recurse(0, {});
    return combinations;
}

/**
 * Split candle data into in-sample and out-of-sample periods.
 * @param {string} dataPath
 * @param {number} inSamplePct - default 70%
 * @returns {{ inSamplePath: string, outOfSamplePath: string, inSampleSize: number, outOfSampleSize: number }}
 */
function splitData(dataPath, inSamplePct = 70) {
    const candles = JSON.parse(readFileSync(dataPath, 'utf-8'));
    const splitIndex = Math.floor(candles.length * (inSamplePct / 100));

    const inSample = candles.slice(0, splitIndex);
    const outOfSample = candles.slice(splitIndex);

    const dir = resolve(dirname(dataPath), 'optimizer_tmp');
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

    const base = basename(dataPath, '.json');
    const inPath = resolve(dir, `${base}_in_sample.json`);
    const outPath = resolve(dir, `${base}_out_of_sample.json`);

    writeFileSync(inPath, JSON.stringify(inSample), 'utf-8');
    writeFileSync(outPath, JSON.stringify(outOfSample), 'utf-8');

    return {
        inSamplePath: inPath,
        outOfSamplePath: outPath,
        inSampleSize: inSample.length,
        outOfSampleSize: outOfSample.length,
    };
}

/**
 * Calculate composite score for ranking.
 * Higher is better. Penalizes drawdown and low trade count.
 * @param {object} summary - Backtest summary
 * @returns {number}
 */
function compositeScore(summary) {
    const sharpe = parseFloat(summary.sharpeRatio) || 0;
    const pf = summary.profitFactor === '∞' ? 10 : parseFloat(summary.profitFactor) || 0;
    const dd = parseFloat(summary.maxDrawdown) || 0;
    const returnPct = parseFloat(summary.returnPct) || 0;
    const trades = summary.totalTrades || 0;

    // Penalize very few trades (not statistically significant)
    const tradePenalty = trades < 5 ? 0.3 : trades < 10 ? 0.7 : 1.0;

    // Composite: weighted sum, heavily favoring Sharpe
    return (sharpe * 0.4 + Math.min(pf, 5) * 0.2 + returnPct * 0.01 - dd * 0.05) * tradePenalty;
}

/**
 * Run the full optimization pipeline.
 * @param {string} dataPath - Path to historical candle data
 * @param {object} [opts]
 * @param {Object<string, number[]>} [opts.searchSpace] - Custom search space
 * @param {number} [opts.topN=10]        - Top N candidates to validate OOS
 * @param {number} [opts.inSamplePct=70] - In-sample percentage
 * @param {boolean} [opts.fast=false]    - Use reduced search space
 */
export async function optimize(dataPath, opts = {}) {
    const searchSpace = opts.searchSpace ?? (opts.fast ? FAST_SEARCH_SPACE : DEFAULT_SEARCH_SPACE);
    const topN = opts.topN ?? 10;
    const inSamplePct = opts.inSamplePct ?? 70;

    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log('  STRATEGY PARAMETER OPTIMIZER');
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');

    // 1. Generate combinations
    const combinations = generateCombinations(searchSpace);
    console.log(`  Parameter space  : ${Object.keys(searchSpace).length} dimensions`);
    console.log(`  Combinations     : ${combinations.length}`);

    // 2. Split data
    const { inSamplePath, outOfSamplePath, inSampleSize, outOfSampleSize } = splitData(dataPath, inSamplePct);
    console.log(`  In-sample candles: ${inSampleSize} (${inSamplePct}%)`);
    console.log(`  OOS candles      : ${outOfSampleSize} (${100 - inSamplePct}%)`);
    console.log(`  Top N for OOS    : ${topN}`);
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');

    // 3. In-sample grid search
    console.log('🔍 Phase 1: In-sample grid search...\n');
    const inSampleResults = [];

    for (let i = 0; i < combinations.length; i++) {
        const config = { ...combinations[i], quiet: true };
        const progress = ((i + 1) / combinations.length * 100).toFixed(0);
        process.stdout.write(`  ⏳ [${progress}%] Testing ${i + 1}/${combinations.length}\r`);

        try {
            const report = await runBacktest(inSamplePath, config);
            inSampleResults.push({
                rank: 0,
                config: combinations[i],
                summary: report.summary,
                score: compositeScore(report.summary),
            });
        } catch (err) {
            // Skip failing configs silently
        }
    }

    console.log('\n');

    // Sort by composite score
    inSampleResults.sort((a, b) => b.score - a.score);
    inSampleResults.forEach((r, i) => { r.rank = i + 1; });

    // 4. Print in-sample top N
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log(`  IN-SAMPLE TOP ${topN} (of ${inSampleResults.length})`);
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');

    printLeaderboard(inSampleResults.slice(0, topN));

    // 5. Walk-forward validation: test top N on out-of-sample
    console.log('\n🔬 Phase 2: Walk-forward validation (out-of-sample)...\n');
    const oosResults = [];

    for (let i = 0; i < Math.min(topN, inSampleResults.length); i++) {
        const candidate = inSampleResults[i];
        const config = { ...candidate.config, quiet: true };

        try {
            const report = await runBacktest(outOfSamplePath, config);
            oosResults.push({
                rank: i + 1,
                config: candidate.config,
                inSample: candidate.summary,
                outOfSample: report.summary,
                inSampleScore: candidate.score,
                oosScore: compositeScore(report.summary),
                robustness: calculateRobustness(candidate.summary, report.summary),
            });
        } catch {
            // Skip
        }
    }

    // Sort OOS results by robustness (IS score × OOS score stability)
    oosResults.sort((a, b) => b.robustness - a.robustness);
    oosResults.forEach((r, i) => { r.rank = i + 1; });

    // 6. Print OOS results
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log('  WALK-FORWARD VALIDATION RESULTS');
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');

    for (const r of oosResults) {
        const flag = r.oosScore > 0 ? '✅' : '⚠️';
        console.log(`\n  ${flag} Rank #${r.rank} | Robustness: ${r.robustness.toFixed(2)}`);
        console.log(`  ┌─ Config: lookback=${r.config.breakoutLookback} volMult=${r.config.volumeMultiplier} atrMult=${r.config.atrMultiplier} atrPeriod=${r.config.atrPeriod}`);
        console.log(`  ├─ In-Sample:  Return=${r.inSample.returnPct}  Sharpe=${r.inSample.sharpeRatio}  PF=${r.inSample.profitFactor}  DD=${r.inSample.maxDrawdown}  Trades=${r.inSample.totalTrades}`);
        console.log(`  └─ Out-Sample: Return=${r.outOfSample.returnPct}  Sharpe=${r.outOfSample.sharpeRatio}  PF=${r.outOfSample.profitFactor}  DD=${r.outOfSample.maxDrawdown}  Trades=${r.outOfSample.totalTrades}`);
    }

    // 7. Best parameter set
    const best = oosResults[0];
    if (best) {
        console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
        console.log('  🏆 OPTIMAL PARAMETERS');
        console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
        for (const [key, value] of Object.entries(best.config)) {
            const envKey = key.replace(/([A-Z])/g, '_$1').toUpperCase();
            console.log(`  ${envKey}=${value}`);
        }
        console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');

        // Generate .env snippet
        const envSnippet = Object.entries(best.config)
            .map(([k, v]) => `${k.replace(/([A-Z])/g, '_$1').toUpperCase()}=${v}`)
            .join('\n');
        console.log('📋 Paste these into your .env:\n');
        console.log(envSnippet);
        console.log('');
    }

    // 8. Save full report
    const reportDir = resolve(dirname(dataPath), 'optimizer_results');
    if (!existsSync(reportDir)) mkdirSync(reportDir, { recursive: true });

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const reportPath = resolve(reportDir, `optimization_${timestamp}.json`);

    const fullReport = {
        timestamp: new Date().toISOString(),
        dataFile: dataPath,
        searchSpace,
        totalCombinations: combinations.length,
        inSamplePct,
        inSampleResults: inSampleResults.slice(0, 20), // top 20
        walkForwardResults: oosResults,
        bestConfig: best?.config ?? null,
        bestRobustness: best?.robustness ?? 0,
    };

    writeFileSync(reportPath, JSON.stringify(fullReport, null, 2), 'utf-8');
    console.log(`📄 Full report saved to ${reportPath}\n`);

    return fullReport;
}

// ============================================================
// Helpers
// ============================================================

/**
 * Print a leaderboard table.
 */
function printLeaderboard(results) {
    console.log(`  ${'#'.padStart(3)} | ${'Return'.padStart(8)} | ${'Sharpe'.padStart(6)} | ${'PF'.padStart(5)} | ${'DD'.padStart(6)} | ${'WR'.padStart(5)} | ${'TRD'.padStart(3)} | Score  | Config`);
    console.log('  ' + '─'.repeat(95));

    for (const r of results) {
        const s = r.summary;
        const configStr = `L=${r.config.breakoutLookback} V=${r.config.volumeMultiplier} A=${r.config.atrMultiplier}/${r.config.atrPeriod}`;
        console.log(
            `  ${String(r.rank).padStart(3)} | ${s.returnPct.padStart(8)} | ${s.sharpeRatio.padStart(6)} | ${String(s.profitFactor).padStart(5)} | ${s.maxDrawdown.padStart(6)} | ${s.winRate.padStart(5)} | ${String(s.totalTrades).padStart(3)} | ${r.score.toFixed(2).padStart(6)} | ${configStr}`
        );
    }
}

/**
 * Calculate robustness — how well IS performance transfers to OOS.
 * A score that rewards consistency between in-sample and out-of-sample.
 * 0 = the strategy completely fell apart OOS; 1+ = held up or improved.
 */
function calculateRobustness(inSample, outOfSample) {
    const isSharpe = parseFloat(inSample.sharpeRatio) || 0;
    const oosSharpe = parseFloat(outOfSample.sharpeRatio) || 0;
    const isPF = inSample.profitFactor === '∞' ? 5 : parseFloat(inSample.profitFactor) || 0;
    const oosPF = outOfSample.profitFactor === '∞' ? 5 : parseFloat(outOfSample.profitFactor) || 0;
    const isReturn = parseFloat(inSample.returnPct) || 0;
    const oosReturn = parseFloat(outOfSample.returnPct) || 0;
    const oosTrades = outOfSample.totalTrades || 0;

    // Penalize if OOS has very few trades
    const tradePenalty = oosTrades < 3 ? 0.3 : oosTrades < 5 ? 0.6 : 1.0;

    // Stability ratios (how much of IS performance transfers)
    const sharpeStability = isSharpe !== 0 ? Math.min(oosSharpe / isSharpe, 2) : (oosSharpe > 0 ? 1 : 0);
    const pfStability = isPF !== 0 ? Math.min(oosPF / isPF, 2) : (oosPF > 0 ? 1 : 0);

    // Absolute OOS quality
    const oosQuality = oosSharpe * 0.5 + Math.min(oosPF, 5) * 0.3 + oosReturn * 0.005;

    return (sharpeStability * 0.3 + pfStability * 0.2 + oosQuality * 0.5) * tradePenalty;
}

// ============================================================
// Exports for testing
// ============================================================

export { generateCombinations, compositeScore, calculateRobustness, splitData };

// ============================================================
// CLI
// ============================================================

if (process.argv[1]?.endsWith('optimizer.mjs')) {
    const dataPath = process.argv[2];
    if (!dataPath) {
        console.error('Usage: node src/optimizer.mjs <data/history/SYMBOL_INTERVAL_DAYS.json> [--fast]');
        process.exit(1);
    }

    const fast = process.argv.includes('--fast');
    await optimize(resolve(dataPath), { fast });
}
