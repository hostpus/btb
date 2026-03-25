// ============================================================
// download-history.mjs — Fetch historical klines from Binance
// Downloads candle data and saves to data/history/<symbol>.json
// Usage: node scripts/download-history.mjs [BTCUSDT] [5m] [30]
// ============================================================

import { writeFileSync, mkdirSync, existsSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const HISTORY_DIR = resolve(__dirname, '..', 'data', 'history');

const BINANCE_KLINES_URL = 'https://api.binance.com/api/v3/klines';

/**
 * Fetch klines from Binance REST API.
 * @param {string} symbol
 * @param {string} interval
 * @param {number} startTime - epoch ms
 * @param {number} endTime   - epoch ms
 * @param {number} limit     - max 1000
 */
async function fetchKlines(symbol, interval, startTime, endTime, limit = 1000) {
    const params = new URLSearchParams({
        symbol, interval, startTime: startTime.toString(),
        endTime: endTime.toString(), limit: limit.toString(),
    });
    const res = await fetch(`${BINANCE_KLINES_URL}?${params.toString()}`);
    if (!res.ok) throw new Error(`Binance error: ${res.status} ${res.statusText}`);
    return res.json();
}

/**
 * Download historical klines in chunks.
 * @param {string} symbol
 * @param {string} interval
 * @param {number} days - number of days to download
 */
async function downloadHistory(symbol, interval, days) {
    if (!existsSync(HISTORY_DIR)) {
        mkdirSync(HISTORY_DIR, { recursive: true });
    }

    const endTime = Date.now();
    const startTime = endTime - days * 24 * 60 * 60 * 1000;

    console.log(`📥 Downloading ${days} days of ${interval} klines for ${symbol}...`);

    const allCandles = [];
    let cursor = startTime;

    while (cursor < endTime) {
        const raw = await fetchKlines(symbol, interval, cursor, endTime);
        if (raw.length === 0) break;

        for (const k of raw) {
            allCandles.push({
                openTime: k[0],
                open: parseFloat(k[1]),
                high: parseFloat(k[2]),
                low: parseFloat(k[3]),
                close: parseFloat(k[4]),
                volume: parseFloat(k[5]),
                closeTime: k[6],
                isFinal: true,
            });
        }

        cursor = raw[raw.length - 1][6] + 1; // next ms after last close time
        process.stdout.write(`  ⏳ ${allCandles.length} candles...\r`);

        // Rate-limit: 100ms between requests
        await new Promise(r => setTimeout(r, 100));
    }

    const filename = `${symbol}_${interval}_${days}d.json`;
    const filepath = resolve(HISTORY_DIR, filename);
    writeFileSync(filepath, JSON.stringify(allCandles), 'utf-8');

    console.log(`\n✅ Saved ${allCandles.length} candles to ${filepath}`);
    return filepath;
}

// --- CLI ---
const symbol = process.argv[2] || 'BTCUSDT';
const interval = process.argv[3] || '5m';
const days = parseInt(process.argv[4] || '30', 10);

await downloadHistory(symbol, interval, days);
