// ============================================================
// executor.mjs — Order Executor Skill runtime (v2)
// Securely signs and routes orders to Binance REST API.
// v2: Exchange Info filtering, OCO bracket orders.
// API keys are ONLY accessed via process.env — never serialized.
// ============================================================

import crypto from 'crypto';
import { BINANCE_REST_BASE, BINANCE_REST_ORDER, BINANCE_REST_ACCOUNT, OrderType, OrderSide } from '../../../src/constants.mjs';
import logger from '../../../src/logger.mjs';
import { adjustQuantity, adjustPrice, validateMinNotional, getSymbolFilters } from '../../../src/exchange-info.mjs';

const BINANCE_OCO_ORDER = '/api/v3/order/oco';

/**
 * Signs a query string with HMAC-SHA256 using the Binance API secret.
 * @param {string} queryString
 * @param {string} secret
 * @returns {string} hex signature
 */
function signPayload(queryString, secret) {
    return crypto.createHmac('sha256', secret).update(queryString).digest('hex');
}

/**
 * Sleep utility for retry backoff.
 * @param {number} ms
 */
function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

export class OrderExecutor {
    /**
     * @param {object} opts
     * @param {string}  opts.apiKey
     * @param {string}  opts.apiSecret
     * @param {boolean} opts.dryRun
     */
    constructor(opts) {
        this._apiKey = opts.apiKey;
        this._apiSecret = opts.apiSecret;
        this._dryRun = opts.dryRun;
        this._usedWeight = 0;

        logger.info({ dryRun: this._dryRun }, 'Order executor initialized');
    }

    /**
     * Execute an order based on a RiskResult.
     * Uses OCO bracket (entry + stop-loss + take-profit) when possible.
     * Applies Exchange Info lot-size/price rounding before submitting.
     * @param {import('../../../src/types.mjs').RiskResult} riskResult
     * @returns {Promise<import('../../../src/types.mjs').OrderResponse>}
     */
    async execute(riskResult) {
        const signal = riskResult.originalSignal;
        const side = signal.type.includes('LONG') ? OrderSide.BUY : OrderSide.SELL;

        // --- Adjust quantity to lot-size filter ---
        const qtyAdj = adjustQuantity(signal.symbol, riskResult.adjustedPositionSize);
        if (!qtyAdj.valid) {
            logger.error({ reason: qtyAdj.reason, rawQty: riskResult.adjustedPositionSize }, '❌ Quantity fails lot-size filter');
            throw new Error(`LOT_SIZE filter: ${qtyAdj.reason}`);
        }
        const quantity = qtyAdj.qty;

        // --- Adjust prices to tick-size filter ---
        const stopLossPrice = adjustPrice(signal.symbol, riskResult.stopLossPrice);
        const takeProfitPrice = adjustPrice(signal.symbol, riskResult.takeProfitPrice);
        const entryPrice = adjustPrice(signal.symbol, signal.price);

        // --- Validate min notional ---
        const notionalCheck = validateMinNotional(signal.symbol, quantity, entryPrice);
        if (!notionalCheck.valid) {
            logger.error({ reason: notionalCheck.reason }, '❌ Order fails MIN_NOTIONAL filter');
            throw new Error(`MIN_NOTIONAL filter: ${notionalCheck.reason}`);
        }

        logger.info({
            symbol: signal.symbol, rawQty: riskResult.adjustedPositionSize,
            adjQty: quantity, stopLoss: stopLossPrice, takeProfit: takeProfitPrice,
        }, '📐 Quantities & prices adjusted to exchange filters');

        // --- Place main MARKET entry order ---
        const mainOrder = await this._placeOrder({
            symbol: signal.symbol,
            side,
            type: OrderType.MARKET,
            quantity,
        });

        // --- Place OCO bracket order (stop-loss + take-profit) ---
        if (mainOrder && stopLossPrice > 0 && takeProfitPrice > 0) {
            const bracketSide = side === OrderSide.BUY ? OrderSide.SELL : OrderSide.BUY;
            await this._placeOCO({
                symbol: signal.symbol,
                side: bracketSide,
                quantity,
                price: takeProfitPrice,   // limit leg (take-profit)
                stopPrice: stopLossPrice,      // stop trigger
                stopLimitPrice: stopLossPrice,     // stop-limit price
                timeInForce: 'GTC',
            });
        } else if (mainOrder && stopLossPrice > 0) {
            // Fallback: just stop-loss if no take-profit
            const slSide = side === OrderSide.BUY ? OrderSide.SELL : OrderSide.BUY;
            await this._placeOrder({
                symbol: signal.symbol,
                side: slSide,
                type: OrderType.STOP_LOSS_LIMIT,
                quantity,
                price: stopLossPrice,
                stopPrice: stopLossPrice,
                timeInForce: 'GTC',
            });
        }

        return mainOrder;
    }

    /**
     * Fetch account balance from Binance.
     * @returns {Promise<number>} USDT free balance
     */
    async getBalance() {
        const params = new URLSearchParams({
            timestamp: Date.now().toString(),
            recvWindow: '5000',
        });

        const signature = signPayload(params.toString(), this._apiSecret);
        params.append('signature', signature);

        const url = `${BINANCE_REST_BASE}${BINANCE_REST_ACCOUNT}?${params.toString()}`;

        if (this._dryRun) {
            logger.info('DRY RUN — returning synthetic balance of 10000 USDT');
            return 10000;
        }

        const res = await this._fetchWithRetry(url, {
            method: 'GET',
            headers: { 'X-MBX-APIKEY': this._apiKey },
        });

        const data = await res.json();
        const usdt = data.balances?.find((b) => b.asset === 'USDT');
        return usdt ? parseFloat(usdt.free) : 0;
    }

    /**
     * Place an OCO (one-cancels-other) bracket order on Binance.
     * This atomically places both a take-profit LIMIT and a stop-loss STOP_LOSS_LIMIT.
     * @param {object} oco
     * @param {string} oco.symbol
     * @param {string} oco.side
     * @param {number} oco.quantity
     * @param {number} oco.price           - Take-profit limit price
     * @param {number} oco.stopPrice       - Stop-loss trigger price
     * @param {number} oco.stopLimitPrice  - Stop-loss limit price
     * @param {string} oco.timeInForce
     * @returns {Promise<import('../../../src/types.mjs').OrderResponse>}
     */
    async _placeOCO(oco) {
        const params = new URLSearchParams({
            symbol: oco.symbol,
            side: oco.side,
            quantity: oco.quantity.toString(),
            price: oco.price.toString(),
            stopPrice: oco.stopPrice.toString(),
            stopLimitPrice: oco.stopLimitPrice.toString(),
            stopLimitTimeInForce: oco.timeInForce,
            timestamp: Date.now().toString(),
            recvWindow: '5000',
        });

        const signature = signPayload(params.toString(), this._apiSecret);
        params.append('signature', signature);

        const url = `${BINANCE_REST_BASE}${BINANCE_OCO_ORDER}`;

        // --- DRY RUN ---
        if (this._dryRun) {
            const synthetic = {
                orderId: `DRY_OCO_${Date.now()}`,
                symbol: oco.symbol,
                status: 'FILLED',
                executedQty: oco.quantity,
                avgPrice: 0,
                timestamp: Date.now(),
                isDryRun: true,
            };
            logger.info({ oco, response: synthetic }, '🧪 DRY RUN — OCO bracket logged (not submitted)');
            return synthetic;
        }

        // --- LIVE OCO ---
        try {
            const res = await this._fetchWithRetry(url, {
                method: 'POST',
                headers: { 'X-MBX-APIKEY': this._apiKey },
                body: params.toString(),
            });

            const data = await res.json();

            if (data.code && data.code < 0) {
                logger.error({ binanceError: data }, '❌ Binance OCO API error');
                throw new Error(`Binance OCO error ${data.code}: ${data.msg}`);
            }

            const response = {
                orderId: data.orderListId?.toString(),
                symbol: oco.symbol,
                status: data.listOrderStatus,
                executedQty: oco.quantity,
                avgPrice: 0,
                timestamp: data.transactionTime || Date.now(),
                isDryRun: false,
            };

            logger.info({ response }, '✅ OCO bracket order placed on Binance');
            return response;

        } catch (err) {
            logger.error({ err, oco }, '❌ Failed to place OCO order — falling back to separate stop-loss');
            // Fallback: place just the stop-loss
            await this._placeOrder({
                symbol: oco.symbol,
                side: oco.side,
                type: OrderType.STOP_LOSS_LIMIT,
                quantity: oco.quantity,
                price: oco.stopLimitPrice,
                stopPrice: oco.stopPrice,
                timeInForce: 'GTC',
            });
            return null;
        }
    }

    /**
     * Place a single order on Binance.
     * @param {import('../../../src/types.mjs').OrderRequest} order
     * @returns {Promise<import('../../../src/types.mjs').OrderResponse>}
     */
    async _placeOrder(order) {
        const params = new URLSearchParams({
            symbol: order.symbol,
            side: order.side,
            type: order.type,
            quantity: order.quantity.toString(),
            timestamp: Date.now().toString(),
            recvWindow: '5000',
        });

        if (order.price) params.append('price', order.price.toString());
        if (order.stopPrice) params.append('stopPrice', order.stopPrice.toString());
        if (order.timeInForce) params.append('timeInForce', order.timeInForce);

        const signature = signPayload(params.toString(), this._apiSecret);
        params.append('signature', signature);

        const url = `${BINANCE_REST_BASE}${BINANCE_REST_ORDER}`;

        // --- DRY RUN ---
        if (this._dryRun) {
            /** @type {import('../../../src/types.mjs').OrderResponse} */
            const synthetic = {
                orderId: `DRY_${Date.now()}`,
                symbol: order.symbol,
                status: 'FILLED',
                executedQty: order.quantity,
                avgPrice: 0, // unknown in dry run
                timestamp: Date.now(),
                isDryRun: true,
            };
            logger.info({ order, response: synthetic }, '🧪 DRY RUN — order logged (not submitted)');
            return synthetic;
        }

        // --- LIVE ORDER ---
        try {
            const res = await this._fetchWithRetry(url, {
                method: 'POST',
                headers: { 'X-MBX-APIKEY': this._apiKey },
                body: params.toString(),
            });

            const data = await res.json();

            if (data.code && data.code < 0) {
                logger.error({ binanceError: data }, '❌ Binance API error');
                throw new Error(`Binance error ${data.code}: ${data.msg}`);
            }

            /** @type {import('../../../src/types.mjs').OrderResponse} */
            const response = {
                orderId: data.orderId?.toString(),
                symbol: data.symbol,
                status: data.status,
                executedQty: parseFloat(data.executedQty || '0'),
                avgPrice: parseFloat(data.cummulativeQuoteQty || '0') / parseFloat(data.executedQty || '1'),
                timestamp: data.transactTime || Date.now(),
                isDryRun: false,
            };

            logger.info({ response }, '✅ Order executed on Binance');
            return response;

        } catch (err) {
            logger.error({ err, order }, '❌ Failed to execute order');
            throw err;
        }
    }

    /**
     * Fetch with exponential backoff retry for transient errors.
     * @param {string} url
     * @param {RequestInit} opts
     * @param {number} [maxRetries=3]
     * @returns {Promise<Response>}
     */
    async _fetchWithRetry(url, opts, maxRetries = 3) {
        let lastError;

        for (let attempt = 0; attempt <= maxRetries; attempt++) {
            try {
                const res = await fetch(url, opts);

                // Track rate-limit weight
                const weight = res.headers.get('X-MBX-USED-WEIGHT-1M');
                if (weight) {
                    this._usedWeight = parseInt(weight, 10);
                    if (this._usedWeight > 1000) {
                        logger.warn({ usedWeight: this._usedWeight }, '⚠️ Approaching Binance rate limit');
                    }
                }

                // Retry on transient errors
                if (res.status === 429 || res.status >= 500) {
                    const backoff = Math.pow(2, attempt) * 1000 + Math.random() * 500;
                    logger.warn({ status: res.status, attempt, backoff }, 'Transient error — retrying');
                    await sleep(backoff);
                    continue;
                }

                // Abort on auth errors
                if (res.status === 401 || res.status === 403) {
                    throw new Error(`Authentication error (${res.status}). Check API key permissions.`);
                }

                return res;

            } catch (err) {
                lastError = err;
                if (err.message.includes('Authentication')) throw err;
                const backoff = Math.pow(2, attempt) * 1000;
                logger.warn({ err: err.message, attempt, backoff }, 'Fetch error — retrying');
                await sleep(backoff);
            }
        }

        throw lastError || new Error('Max retries exceeded');
    }
}

// --- CLI standalone mode ---
if (process.argv.includes('--test')) {
    const { loadDryRunFilters } = await import('../../../src/exchange-info.mjs');
    const cfg = (await import('../../../src/config.mjs')).default;

    loadDryRunFilters(['BTCUSDT']);

    const executor = new OrderExecutor({
        apiKey: cfg.binanceApiKey,
        apiSecret: cfg.binanceApiSecret,
        dryRun: true, // always dry-run in test mode
    });

    const testResult = {
        decision: 'APPROVED',
        adjustedPositionSize: 0.001,
        stopLossPrice: 49000,
        takeProfitPrice: 52000,
        riskAmount: 150,
        reason: 'Test',
        originalSignal: {
            type: 'LONG_ENTRY', symbol: 'BTCUSDT', price: 50000,
            stopLoss: 49000, confidence: 0.8, volume: 100,
            avgVolume: 50, rsi: 55, timestamp: Date.now(),
        },
    };

    const response = await executor.execute(testResult);
    console.log(JSON.stringify(response, null, 2));
}
