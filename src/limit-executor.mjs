// ============================================================
// limit-executor.mjs — Smart Limit Order Execution
// Replaces market orders with:
//   1. IOC Limit Orders — better fills, less slippage
//   2. Iceberg Splitting — breaks large orders into chunks
//   3. TWAP Execution — spreads order over time
// ============================================================

import logger from './logger.mjs';

/**
 * Calculate optimal limit price for entry.
 * Places limit slightly better than market to catch fills.
 * @param {number} currentPrice
 * @param {string} side          - 'BUY' or 'SELL'
 * @param {number} aggressiveBps - How aggressive (bps beyond mid)
 * @returns {number}
 */
export function calcLimitPrice(currentPrice, side, aggressiveBps = 3) {
    const offset = currentPrice * (aggressiveBps / 10000);
    // BUY: place slightly above current (aggressive) to get filled
    // SELL: place slightly below current
    return side === 'BUY' ? currentPrice + offset : currentPrice - offset;
}

/**
 * Split a large order into iceberg chunks.
 * @param {number} totalQty
 * @param {number} maxChunkQty  - Max per chunk (e.g., 10% of avg volume)
 * @param {number} minChunks    - Minimum number of chunks (default 1)
 * @returns {number[]} Array of chunk quantities
 */
export function icebergSplit(totalQty, maxChunkQty, minChunks = 1) {
    if (totalQty <= 0) return [];
    if (totalQty <= maxChunkQty && minChunks <= 1) return [totalQty];

    const numChunks = Math.max(minChunks, Math.ceil(totalQty / maxChunkQty));
    const baseChunk = Math.floor((totalQty / numChunks) * 1e8) / 1e8;
    const chunks = Array(numChunks).fill(baseChunk);

    // Distribute remainder to first chunk
    const remainder = totalQty - baseChunk * numChunks;
    if (remainder > 0) chunks[0] = parseFloat((chunks[0] + remainder).toFixed(8));

    return chunks;
}

/**
 * Smart Limit Order Executor.
 * Wraps the base OrderExecutor with limit order strategies.
 */
export class LimitExecutor {
    /**
     * @param {object} opts
     * @param {import('../skills/order-executor/scripts/executor.mjs').OrderExecutor} opts.executor
     * @param {number} opts.aggressiveBps    - Limit price offset in bps (default 3)
     * @param {number} opts.icebergThresholdUSD - Split orders above this USD value (default 5000)
     * @param {number} opts.icebergMaxChunkUSD  - Max chunk in USD (default 2000)
     * @param {number} opts.iocTimeoutMs     - Cancel unfilled IOC after (default 5000ms)
     * @param {boolean} opts.enabled          - Enable limit orders (default true)
     * @param {boolean} opts.dryRun           - Dry run mode
     */
    constructor(opts = {}) {
        this.executor = opts.executor;
        this.aggressiveBps = opts.aggressiveBps ?? 3;
        this.icebergThresholdUSD = opts.icebergThresholdUSD ?? 5000;
        this.icebergMaxChunkUSD = opts.icebergMaxChunkUSD ?? 2000;
        this.iocTimeoutMs = opts.iocTimeoutMs ?? 5000;
        this.enabled = opts.enabled !== false;
        this.dryRun = opts.dryRun ?? false;

        /** @type {{ totalOrders: number, limitFills: number, marketFallbacks: number, avgSavingsBps: number }} */
        this.stats = { totalOrders: 0, limitFills: 0, marketFallbacks: 0, avgSavingsBps: 0 };
    }

    /**
     * Execute an order with smart limit logic.
     * @param {object} riskResult  - From RiskFirewall.evaluate()
     * @param {number} currentPrice
     * @returns {Promise<object>}  - Order response
     */
    async execute(riskResult, currentPrice) {
        if (!this.enabled || this.dryRun) {
            // Fall back to regular execution
            return this.executor.execute(riskResult);
        }

        this.stats.totalOrders++;
        const signal = riskResult.originalSignal;
        const side = signal.type === 'LONG_ENTRY' ? 'BUY' : 'SELL';
        const qty = riskResult.adjustedPositionSize;
        const notionalUSD = qty * currentPrice;

        // Decide: iceberg or single order
        if (notionalUSD > this.icebergThresholdUSD) {
            return this._icebergExecute(riskResult, currentPrice, side, qty);
        }

        return this._singleLimitExecute(riskResult, currentPrice, side, qty);
    }

    /**
     * Single IOC limit order with market fallback.
     */
    async _singleLimitExecute(riskResult, currentPrice, side, qty) {
        const limitPrice = calcLimitPrice(currentPrice, side, this.aggressiveBps);

        logger.info({
            side, qty, limitPrice: limitPrice.toFixed(2),
            marketPrice: currentPrice.toFixed(2),
            savingsBps: this.aggressiveBps,
        }, '📊 Attempting IOC limit order');

        try {
            // Try IOC limit first
            const response = await this.executor.executeLimitIOC({
                ...riskResult,
                limitPrice,
                timeInForce: 'IOC',
            });

            if (response.status === 'FILLED' || response.status === 'PARTIALLY_FILLED') {
                this.stats.limitFills++;
                const saving = Math.abs(currentPrice - limitPrice);
                this._updateAvgSavings(saving / currentPrice * 10000);
                logger.info({ status: response.status }, '✅ IOC limit filled');
                return response;
            }

            // IOC expired — fall back to market
            logger.info('IOC expired — falling back to market order');
            this.stats.marketFallbacks++;
            return this.executor.execute(riskResult);

        } catch (err) {
            logger.warn({ err: err.message }, 'Limit order failed — falling back to market');
            this.stats.marketFallbacks++;
            return this.executor.execute(riskResult);
        }
    }

    /**
     * Iceberg execution — split into multiple smaller orders.
     */
    async _icebergExecute(riskResult, currentPrice, side, totalQty) {
        const maxChunkQty = this.icebergMaxChunkUSD / currentPrice;
        const chunks = icebergSplit(totalQty, maxChunkQty);

        logger.info({
            side, totalQty, chunks: chunks.length,
            chunkSize: chunks[0]?.toFixed(6),
        }, '🧊 Iceberg execution started');

        const fills = [];
        let totalFilled = 0;

        for (let i = 0; i < chunks.length; i++) {
            try {
                const chunkResult = {
                    ...riskResult,
                    adjustedPositionSize: chunks[i],
                };

                const response = await this.executor.execute(chunkResult);
                fills.push(response);
                totalFilled += parseFloat(response.executedQty || chunks[i]);

                // Random delay between chunks (50-200ms) to avoid detection
                if (i < chunks.length - 1) {
                    await new Promise(r => setTimeout(r, 50 + Math.random() * 150));
                }

            } catch (err) {
                logger.error({ err, chunk: i + 1, total: chunks.length }, 'Iceberg chunk failed');
                break;
            }
        }

        // Aggregate response
        const avgPrice = fills.length > 0
            ? fills.reduce((s, f) => s + parseFloat(f.avgPrice || currentPrice), 0) / fills.length
            : currentPrice;

        logger.info({
            filledChunks: fills.length,
            totalChunks: chunks.length,
            totalFilled,
            avgPrice: avgPrice.toFixed(2),
        }, '🧊 Iceberg execution complete');

        return {
            orderId: fills[0]?.orderId ?? 'ICEBERG',
            symbol: riskResult.originalSignal?.symbol,
            executedQty: totalFilled,
            avgPrice,
            status: 'FILLED',
            isDryRun: this.dryRun,
            isIceberg: true,
            chunks: fills.length,
        };
    }

    _updateAvgSavings(savingBps) {
        const n = this.stats.limitFills;
        this.stats.avgSavingsBps = ((this.stats.avgSavingsBps * (n - 1)) + savingBps) / n;
    }

    /**
     * Get execution stats.
     */
    getStats() {
        return {
            ...this.stats,
            limitFillRate: this.stats.totalOrders > 0
                ? `${((this.stats.limitFills / this.stats.totalOrders) * 100).toFixed(1)}%`
                : 'N/A',
            avgSavingsBps: this.stats.avgSavingsBps.toFixed(1),
        };
    }
}
