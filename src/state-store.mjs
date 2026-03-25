// ============================================================
// state-store.mjs — Persistent JSON file store
// Survives process restarts. Stores daily P&L, active positions,
// kill-switch state, and trade log.
// ============================================================

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import logger from './logger.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = resolve(__dirname, '..', 'data');
const STATE_FILE = resolve(DATA_DIR, 'state.json');

/**
 * @typedef {Object} PersistedState
 * @property {string}   dayDate          - ISO date string (YYYY-MM-DD)
 * @property {number}   dailyStartBalance
 * @property {number}   dailyPnL
 * @property {number}   portfolioBalance
 * @property {boolean}  killSwitch
 * @property {Array}    tradeLog
 * @property {Object}   activePositions  - Map<symbol, position> serialized
 * @property {number}   lastUpdated      - epoch ms
 */

/** Default empty state */
function defaultState() {
    return {
        dayDate: new Date().toISOString().split('T')[0],
        dailyStartBalance: 0,
        dailyPnL: 0,
        portfolioBalance: 0,
        killSwitch: false,
        tradeLog: [],
        activePositions: {},
        lastUpdated: Date.now(),
    };
}

export class StateStore {
    constructor() {
        // Ensure data directory exists
        if (!existsSync(DATA_DIR)) {
            mkdirSync(DATA_DIR, { recursive: true });
        }
        this._state = this._load();
        logger.info({ stateFile: STATE_FILE }, 'State store initialized');
    }

    /**
     * Load state from disk. Returns default state if file doesn't exist.
     * @returns {PersistedState}
     */
    _load() {
        try {
            if (existsSync(STATE_FILE)) {
                const raw = readFileSync(STATE_FILE, 'utf-8');
                const state = JSON.parse(raw);
                logger.info({ dayDate: state.dayDate, portfolioBalance: state.portfolioBalance }, 'State restored from disk');
                return state;
            }
        } catch (err) {
            logger.warn({ err: err.message }, 'Failed to read state file — starting fresh');
        }
        return defaultState();
    }

    /**
     * Persist current state to disk (atomic-ish via sync write).
     */
    save() {
        try {
            this._state.lastUpdated = Date.now();
            writeFileSync(STATE_FILE, JSON.stringify(this._state, null, 2), 'utf-8');
        } catch (err) {
            logger.error({ err: err.message }, 'Failed to persist state');
        }
    }

    /** @returns {PersistedState} */
    get state() { return this._state; }

    /**
     * Update specific fields and persist.
     * @param {Partial<PersistedState>} updates
     */
    update(updates) {
        Object.assign(this._state, updates);
        this.save();
    }

    // ---- Convenience methods ----

    /** @param {string} symbol @param {object} position */
    setActivePosition(symbol, position) {
        this._state.activePositions[symbol] = position;
        this.save();
    }

    /** @param {string} symbol */
    removeActivePosition(symbol) {
        delete this._state.activePositions[symbol];
        this.save();
    }

    /** @returns {Map<string, object>} */
    getActivePositions() {
        return new Map(Object.entries(this._state.activePositions));
    }

    /** @param {object} trade */
    addTrade(trade) {
        this._state.tradeLog.push(trade);
        this.save();
    }

    /**
     * Check if the day has rolled over and reset daily counters.
     * @param {number} currentBalance
     * @returns {boolean} true if day rolled over
     */
    checkDayRollover(currentBalance) {
        const today = new Date().toISOString().split('T')[0];
        if (today !== this._state.dayDate) {
            logger.info({ previousDay: this._state.dayDate, newDay: today, previousPnL: this._state.dailyPnL }, '📅 Day rollover — resetting daily counters');
            this._state.dayDate = today;
            this._state.dailyStartBalance = currentBalance;
            this._state.dailyPnL = 0;
            this._state.killSwitch = false;
            this._state.tradeLog = [];
            this.save();
            return true;
        }
        return false;
    }

    /**
     * Wipe the state file (for testing or manual reset).
     */
    reset() {
        this._state = defaultState();
        this.save();
        logger.info('State store reset');
    }
}

// Export singleton
export const stateStore = new StateStore();
