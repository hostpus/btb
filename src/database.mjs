// ============================================================
// database.mjs — SQLite database backend
// Replaces JSON state for audit trails and historical analysis.
// Uses better-sqlite3 for synchronous, zero-dependency perf.
// Falls back to JSON state if SQLite is unavailable.
// ============================================================

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import logger from './logger.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = resolve(__dirname, '..', 'data');
const DB_PATH = resolve(DATA_DIR, 'trading.db');
const JSON_FALLBACK_PATH = resolve(DATA_DIR, 'trades.json');

let db = null;
let usingSqlite = false;

/**
 * Initialize the database. Tries SQLite first, falls back to JSON.
 */
export async function initDatabase() {
    if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });

    try {
        // Dynamic import to avoid hard dependency
        const { default: Database } = await import('better-sqlite3');
        db = new Database(DB_PATH);

        // Enable WAL mode for better concurrent read performance
        db.pragma('journal_mode = WAL');
        db.pragma('synchronous = NORMAL');

        // Create tables
        db.exec(`
      CREATE TABLE IF NOT EXISTS trades (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        symbol      TEXT NOT NULL,
        side        TEXT NOT NULL,
        entry_price REAL NOT NULL,
        exit_price  REAL,
        quantity    REAL NOT NULL,
        pnl         REAL,
        commission  REAL DEFAULT 0,
        slippage_bps REAL DEFAULT 0,
        strategy    TEXT,
        exit_reason TEXT,
        entry_time  INTEGER NOT NULL,
        exit_time   INTEGER,
        is_paper    INTEGER DEFAULT 0,
        created_at  TEXT DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS daily_summary (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        date           TEXT UNIQUE NOT NULL,
        start_balance  REAL NOT NULL,
        end_balance    REAL,
        net_pnl        REAL,
        total_trades   INTEGER DEFAULT 0,
        win_count      INTEGER DEFAULT 0,
        loss_count     INTEGER DEFAULT 0,
        max_drawdown   REAL DEFAULT 0,
        kill_switch    INTEGER DEFAULT 0,
        created_at     TEXT DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS signals (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        symbol     TEXT NOT NULL,
        type       TEXT NOT NULL,
        price      REAL NOT NULL,
        strategy   TEXT,
        decision   TEXT,
        reason     TEXT,
        timestamp  INTEGER NOT NULL,
        created_at TEXT DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS positions (
        symbol      TEXT PRIMARY KEY,
        side        TEXT NOT NULL,
        entry_price REAL NOT NULL,
        quantity    REAL NOT NULL,
        stop_loss   REAL,
        order_id    TEXT,
        entry_time  INTEGER NOT NULL,
        updated_at  TEXT DEFAULT (datetime('now'))
      );

      CREATE INDEX IF NOT EXISTS idx_trades_symbol ON trades(symbol);
      CREATE INDEX IF NOT EXISTS idx_trades_entry_time ON trades(entry_time);
      CREATE INDEX IF NOT EXISTS idx_signals_timestamp ON signals(timestamp);
      CREATE INDEX IF NOT EXISTS idx_daily_summary_date ON daily_summary(date);
    `);

        usingSqlite = true;
        logger.info({ dbPath: DB_PATH }, '🗄️ SQLite database initialized');

    } catch (err) {
        logger.warn({ err: err.message }, 'SQLite unavailable — using JSON fallback (run: npm install better-sqlite3)');
        usingSqlite = false;
    }
}

// ============================================================
// Trade CRUD
// ============================================================

/**
 * Record an opened trade.
 * @returns {number | null} trade ID
 */
export function recordTradeOpen({ symbol, side, entryPrice, quantity, strategy }) {
    if (!usingSqlite) {
        _jsonAppend('trades', { symbol, side, entryPrice, quantity, strategy, entryTime: Date.now() });
        return null;
    }

    const stmt = db.prepare(`
    INSERT INTO trades (symbol, side, entry_price, quantity, strategy, entry_time)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
    const result = stmt.run(symbol, side, entryPrice, quantity, strategy ?? 'breakout', Date.now());
    return result.lastInsertRowid;
}

/**
 * Record a closed trade.
 */
export function recordTradeClose({ tradeId, exitPrice, pnl, commission, slippageBps, exitReason }) {
    if (!usingSqlite) {
        _jsonAppend('closedTrades', { tradeId, exitPrice, pnl, commission, slippageBps, exitReason, exitTime: Date.now() });
        return;
    }

    const stmt = db.prepare(`
    UPDATE trades SET exit_price = ?, pnl = ?, commission = ?, slippage_bps = ?,
      exit_reason = ?, exit_time = ?
    WHERE id = ?
  `);
    stmt.run(exitPrice, pnl, commission ?? 0, slippageBps ?? 0, exitReason, Date.now(), tradeId);
}

/**
 * Record a signal (approved or rejected).
 */
export function recordSignal({ symbol, type, price, strategy, decision, reason }) {
    if (!usingSqlite) {
        _jsonAppend('signals', { symbol, type, price, strategy, decision, reason, timestamp: Date.now() });
        return;
    }

    const stmt = db.prepare(`
    INSERT INTO signals (symbol, type, price, strategy, decision, reason, timestamp)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
    stmt.run(symbol, type, price, strategy ?? 'breakout', decision, reason, Date.now());
}

/**
 * Save or update daily summary.
 */
export function upsertDailySummary({ date, startBalance, endBalance, netPnL, totalTrades, winCount, lossCount, maxDrawdown, killSwitch }) {
    if (!usingSqlite) {
        _jsonAppend('dailySummaries', { date, startBalance, endBalance, netPnL, totalTrades, winCount, lossCount, maxDrawdown, killSwitch });
        return;
    }

    const stmt = db.prepare(`
    INSERT INTO daily_summary (date, start_balance, end_balance, net_pnl, total_trades, win_count, loss_count, max_drawdown, kill_switch)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(date) DO UPDATE SET
      end_balance = excluded.end_balance, net_pnl = excluded.net_pnl,
      total_trades = excluded.total_trades, win_count = excluded.win_count,
      loss_count = excluded.loss_count, max_drawdown = excluded.max_drawdown,
      kill_switch = excluded.kill_switch
  `);
    stmt.run(date, startBalance, endBalance, netPnL, totalTrades, winCount, lossCount, maxDrawdown, killSwitch ? 1 : 0);
}

// ============================================================
// Queries
// ============================================================

/**
 * Get trades for a date range.
 * @param {number} startTime - epoch ms
 * @param {number} endTime   - epoch ms
 * @returns {Array}
 */
export function getTrades(startTime, endTime) {
    if (!usingSqlite) return _jsonRead('trades');
    return db.prepare('SELECT * FROM trades WHERE entry_time >= ? AND entry_time <= ? ORDER BY entry_time').all(startTime, endTime);
}

/**
 * Get aggregate P&L stats.
 */
export function getPnLStats() {
    if (!usingSqlite) return {};
    return db.prepare(`
    SELECT
      COUNT(*) as total_trades,
      SUM(CASE WHEN pnl > 0 THEN 1 ELSE 0 END) as wins,
      SUM(CASE WHEN pnl <= 0 THEN 1 ELSE 0 END) as losses,
      SUM(pnl) as total_pnl,
      AVG(pnl) as avg_pnl,
      MAX(pnl) as best_trade,
      MIN(pnl) as worst_trade,
      SUM(commission) as total_commission,
      AVG(slippage_bps) as avg_slippage_bps
    FROM trades WHERE exit_price IS NOT NULL
  `).get();
}

/**
 * Get daily summaries for a date range.
 */
export function getDailySummaries(startDate, endDate) {
    if (!usingSqlite) return _jsonRead('dailySummaries');
    return db.prepare('SELECT * FROM daily_summary WHERE date >= ? AND date <= ? ORDER BY date').all(startDate, endDate);
}

/**
 * Get signal history.
 */
export function getSignals(limit = 100) {
    if (!usingSqlite) return _jsonRead('signals');
    return db.prepare('SELECT * FROM signals ORDER BY timestamp DESC LIMIT ?').all(limit);
}

/**
 * Check if database is using SQLite or JSON fallback.
 */
export function isUsingSqlite() {
    return usingSqlite;
}

// ============================================================
// JSON fallback helpers
// ============================================================

function _jsonRead(collection) {
    try {
        if (!existsSync(JSON_FALLBACK_PATH)) return [];
        const data = JSON.parse(readFileSync(JSON_FALLBACK_PATH, 'utf-8'));
        return data[collection] ?? [];
    } catch { return []; }
}

function _jsonAppend(collection, record) {
    let data = {};
    try {
        if (existsSync(JSON_FALLBACK_PATH)) {
            data = JSON.parse(readFileSync(JSON_FALLBACK_PATH, 'utf-8'));
        }
    } catch { }
    if (!data[collection]) data[collection] = [];
    data[collection].push(record);
    writeFileSync(JSON_FALLBACK_PATH, JSON.stringify(data, null, 2), 'utf-8');
}

/**
 * Close the database connection.
 */
export function closeDatabase() {
    if (db) {
        db.close();
        logger.info('SQLite database closed');
    }
}
