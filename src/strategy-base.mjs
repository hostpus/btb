// ============================================================
// strategy-base.mjs — Pluggable Strategy Interface
// All strategies extend BaseStrategy and implement evaluate().
// The orchestrator runs multiple strategies in parallel and
// deduplicates signals across them.
// ============================================================

import { EventEmitter } from 'events';
import { SignalType } from './constants.mjs';
import logger from './logger.mjs';

/**
 * @typedef {import('./types.mjs').Signal} Signal
 * @typedef {import('./types.mjs').Candle} Candle
 */

/**
 * Abstract base class for all trading strategies.
 * Subclasses must implement `evaluate(symbol, candles)`.
 */
export class BaseStrategy extends EventEmitter {
    /**
     * @param {object} opts
     * @param {string}   opts.name     - Strategy name (e.g. 'breakout', 'mean-reversion')
     * @param {string[]} opts.symbols
     */
    constructor(opts) {
        super();
        this.name = opts.name;
        this.symbols = opts.symbols;
        this.enabled = true;
    }

    /**
     * Evaluate a candle window and emit signals.
     * Must be implemented by subclasses.
     * @param {string}  symbol
     * @param {Candle[]} candles - Recent candles (oldest first)
     * @abstract
     */
    evaluate(symbol, candles) {
        throw new Error(`Strategy ${this.name} must implement evaluate()`);
    }

    /**
     * Emit a signal with strategy attribution.
     * @param {Signal} signal
     */
    emitSignal(signal) {
        signal.strategy = this.name;
        logger.info({ strategy: this.name, type: signal.type, symbol: signal.symbol }, `📡 [${this.name}] signal`);
        this.emit('signal', signal);
    }

    /** Enable this strategy */
    enable() { this.enabled = true; }
    /** Disable this strategy */
    disable() { this.enabled = false; }
}

/**
 * Strategy Manager — runs multiple strategies in parallel
 * and deduplicates signals.
 */
export class StrategyManager extends EventEmitter {
    constructor() {
        super();
        /** @type {BaseStrategy[]} */
        this._strategies = [];
        /** @type {Map<string, number>} symbol → last signal timestamp to dedup */
        this._lastSignalTime = new Map();
        this._dedupeWindowMs = 5000; // 5s dedup window
    }

    /**
     * Register a strategy.
     * @param {BaseStrategy} strategy
     */
    register(strategy) {
        this._strategies.push(strategy);

        strategy.on('signal', (signal) => {
            if (!strategy.enabled) return;

            // Deduplicate: don't emit the same direction for the same symbol within the window
            const key = `${signal.symbol}_${signal.type}`;
            const lastTime = this._lastSignalTime.get(key) ?? 0;
            if (Date.now() - lastTime < this._dedupeWindowMs) {
                logger.debug({ key, strategy: strategy.name }, 'Signal deduped');
                return;
            }

            this._lastSignalTime.set(key, Date.now());
            this.emit('signal', signal);
        });

        logger.info({ strategy: strategy.name, symbols: strategy.symbols }, 'Strategy registered');
    }

    /**
     * Feed candles to all strategies.
     * @param {string}  symbol
     * @param {Candle[]} candles
     */
    evaluate(symbol, candles) {
        for (const strategy of this._strategies) {
            if (!strategy.enabled) continue;
            if (!strategy.symbols.includes(symbol)) continue;
            try {
                strategy.evaluate(symbol, candles);
            } catch (err) {
                logger.error({ err, strategy: strategy.name, symbol }, 'Strategy evaluation error');
            }
        }
    }

    /**
     * Get status of all registered strategies.
     */
    getStatus() {
        return this._strategies.map(s => ({
            name: s.name,
            enabled: s.enabled,
            symbols: s.symbols,
        }));
    }

    /**
     * Enable/disable a strategy by name.
     * @param {string}  name
     * @param {boolean} enabled
     */
    setEnabled(name, enabled) {
        const strategy = this._strategies.find(s => s.name === name);
        if (strategy) {
            strategy.enabled = enabled;
            logger.info({ strategy: name, enabled }, 'Strategy toggled');
        }
    }
}
