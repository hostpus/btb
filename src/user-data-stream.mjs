// ============================================================
// user-data-stream.mjs — Binance User Data Stream
// Real-time fill confirmations, partial fill handling,
// stop-loss trigger detection via WebSocket.
// ============================================================

import WebSocket from 'ws';
import { EventEmitter } from 'events';
import { BINANCE_REST_BASE } from './constants.mjs';
import logger from './logger.mjs';

const LISTEN_KEY_ENDPOINT = '/api/v3/userDataStream';
const USER_WS_BASE = 'wss://stream.binance.com:9443/ws';
const KEEPALIVE_INTERVAL_MS = 30 * 60 * 1000; // 30 min (Binance requires every 60 min)

export class UserDataStream extends EventEmitter {
    /**
     * @param {object} opts
     * @param {string} opts.apiKey
     */
    constructor(opts) {
        super();
        this._apiKey = opts.apiKey;
        this._listenKey = null;
        this._ws = null;
        this._keepaliveTimer = null;
        this._running = false;
        this._reconnectCount = 0;
    }

    /**
     * Start the user data stream.
     * Creates a listenKey, connects to WS, and sets up keepalive.
     */
    async start() {
        this._running = true;
        try {
            this._listenKey = await this._createListenKey();
            this._connectWS();
            this._startKeepalive();
            logger.info('User data stream started');
        } catch (err) {
            logger.error({ err: err.message }, 'Failed to start user data stream');
            // Retry after 10s
            if (this._running) {
                setTimeout(() => this.start(), 10000);
            }
        }
    }

    /** Stop the stream. */
    async stop() {
        this._running = false;
        if (this._keepaliveTimer) {
            clearInterval(this._keepaliveTimer);
            this._keepaliveTimer = null;
        }
        if (this._ws) {
            this._ws.close();
            this._ws = null;
        }
        if (this._listenKey) {
            await this._deleteListenKey().catch(() => { });
            this._listenKey = null;
        }
        logger.info('User data stream stopped');
    }

    /**
     * Create a listenKey for the user data stream.
     * @returns {Promise<string>}
     */
    async _createListenKey() {
        const url = `${BINANCE_REST_BASE}${LISTEN_KEY_ENDPOINT}`;
        const res = await fetch(url, {
            method: 'POST',
            headers: { 'X-MBX-APIKEY': this._apiKey },
        });

        if (!res.ok) {
            throw new Error(`Failed to create listenKey: ${res.status} ${res.statusText}`);
        }

        const data = await res.json();
        logger.info({ listenKey: data.listenKey?.slice(0, 8) + '...' }, 'Listen key created');
        return data.listenKey;
    }

    /**
     * Keepalive: PUT to extend the listenKey (every 30 min).
     */
    async _keepaliveListenKey() {
        if (!this._listenKey) return;

        try {
            const url = `${BINANCE_REST_BASE}${LISTEN_KEY_ENDPOINT}`;
            const res = await fetch(url, {
                method: 'PUT',
                headers: { 'X-MBX-APIKEY': this._apiKey },
                body: new URLSearchParams({ listenKey: this._listenKey }).toString(),
            });

            if (!res.ok) {
                logger.warn({ status: res.status }, 'Listen key keepalive failed — reconnecting');
                await this.stop();
                await this.start();
            } else {
                logger.debug('Listen key keepalive sent');
            }
        } catch (err) {
            logger.error({ err: err.message }, 'Listen key keepalive error');
        }
    }

    /**
     * Delete the listenKey (cleanup).
     */
    async _deleteListenKey() {
        if (!this._listenKey) return;
        const url = `${BINANCE_REST_BASE}${LISTEN_KEY_ENDPOINT}`;
        await fetch(url, {
            method: 'DELETE',
            headers: { 'X-MBX-APIKEY': this._apiKey },
            body: new URLSearchParams({ listenKey: this._listenKey }).toString(),
        });
    }

    _startKeepalive() {
        if (this._keepaliveTimer) clearInterval(this._keepaliveTimer);
        this._keepaliveTimer = setInterval(() => this._keepaliveListenKey(), KEEPALIVE_INTERVAL_MS);
    }

    _connectWS() {
        const url = `${USER_WS_BASE}/${this._listenKey}`;
        this._ws = new WebSocket(url);

        this._ws.on('open', () => {
            this._reconnectCount = 0;
            logger.info('User data WS connected');
        });

        this._ws.on('message', (raw) => {
            try {
                const event = JSON.parse(raw.toString());
                this._handleEvent(event);
            } catch (err) {
                logger.error({ err }, 'Failed to parse user data event');
            }
        });

        this._ws.on('close', (code) => {
            logger.warn({ code }, 'User data WS closed');
            if (this._running) {
                this._reconnectCount++;
                const delay = Math.min(5000 * Math.pow(1.5, this._reconnectCount - 1), 60000);
                logger.info({ reconnectIn: delay }, 'Scheduling user data WS reconnect');
                setTimeout(() => this.start(), delay);
            }
        });

        this._ws.on('error', (err) => {
            logger.error({ err }, 'User data WS error');
        });

        // Ping every 3 minutes
        const pingTimer = setInterval(() => {
            if (this._ws?.readyState === WebSocket.OPEN) {
                this._ws.ping();
            }
        }, 3 * 60 * 1000);

        this._ws.on('close', () => clearInterval(pingTimer));
    }

    /**
     * Handle events from the user data stream.
     * Emits typed events for downstream consumption.
     * @param {object} event
     */
    _handleEvent(event) {
        const eventType = event.e;

        switch (eventType) {
            case 'executionReport': {
                this._handleExecutionReport(event);
                break;
            }
            case 'outboundAccountPosition': {
                // Account balance update
                const balances = event.B?.map(b => ({
                    asset: b.a,
                    free: parseFloat(b.f),
                    locked: parseFloat(b.l),
                })) ?? [];

                this.emit('balanceUpdate', { balances, timestamp: event.E });
                logger.debug({ assets: balances.length }, 'Balance update received');
                break;
            }
            case 'balanceUpdate': {
                this.emit('balanceUpdate', {
                    asset: event.a,
                    delta: parseFloat(event.d),
                    timestamp: event.E,
                });
                break;
            }
            default:
                logger.debug({ eventType }, 'Unhandled user data event');
        }
    }

    /**
     * Parse and emit execution report events.
     * @param {object} report
     */
    _handleExecutionReport(report) {
        const parsed = {
            symbol: report.s,
            side: report.S,       // BUY or SELL
            orderType: report.o,       // MARKET, LIMIT, STOP_LOSS_LIMIT, etc.
            orderStatus: report.X,       // NEW, PARTIALLY_FILLED, FILLED, CANCELED, etc.
            orderId: report.i?.toString(),
            clientOrderId: report.c,
            executionType: report.x,       // NEW, TRADE, CANCELED, REPLACED, EXPIRED
            lastFilledQty: parseFloat(report.l || '0'),
            lastFilledPrice: parseFloat(report.L || '0'),
            cumulativeQty: parseFloat(report.z || '0'),
            cumulativeQuoteQty: parseFloat(report.Z || '0'),
            commission: parseFloat(report.n || '0'),
            commissionAsset: report.N,
            tradeTime: report.T,
            isOrderWorking: report.w,
        };

        // Calculate average fill price
        parsed.avgPrice = parsed.cumulativeQty > 0
            ? parsed.cumulativeQuoteQty / parsed.cumulativeQty
            : 0;

        switch (parsed.executionType) {
            case 'TRADE':
                if (parsed.orderStatus === 'FILLED') {
                    logger.info({
                        symbol: parsed.symbol, side: parsed.side, qty: parsed.cumulativeQty,
                        avgPrice: parsed.avgPrice.toFixed(2), orderId: parsed.orderId,
                    }, '✅ Order fully filled');
                    this.emit('orderFilled', parsed);

                } else if (parsed.orderStatus === 'PARTIALLY_FILLED') {
                    logger.info({
                        symbol: parsed.symbol, side: parsed.side,
                        filledQty: parsed.lastFilledQty, totalQty: parsed.cumulativeQty,
                        lastPrice: parsed.lastFilledPrice, orderId: parsed.orderId,
                    }, '⏳ Order partially filled');
                    this.emit('partialFill', parsed);
                }
                break;

            case 'CANCELED':
            case 'EXPIRED':
                logger.warn({
                    symbol: parsed.symbol, side: parsed.side, orderId: parsed.orderId,
                    status: parsed.executionType,
                }, `⚠️ Order ${parsed.executionType.toLowerCase()}`);
                this.emit('orderCanceled', parsed);
                break;

            case 'NEW':
                logger.debug({
                    symbol: parsed.symbol, side: parsed.side, type: parsed.orderType,
                    orderId: parsed.orderId,
                }, '📋 New order acknowledged');
                this.emit('orderNew', parsed);
                break;

            default:
                logger.debug({ executionType: parsed.executionType }, 'Other execution event');
        }

        // Detect stop-loss triggers specifically
        if (parsed.orderType === 'STOP_LOSS_LIMIT' && parsed.executionType === 'TRADE') {
            logger.warn({
                symbol: parsed.symbol, price: parsed.lastFilledPrice,
            }, '🔔 Stop-loss order triggered');
            this.emit('stopLossTriggered', parsed);
        }
    }
}
