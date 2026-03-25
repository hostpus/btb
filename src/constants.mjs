// ============================================================
// constants.mjs — Binance endpoints, enums, magic numbers
// ============================================================

// --- Binance REST API ---
export const BINANCE_REST_BASE = 'https://api.binance.com';
export const BINANCE_REST_ORDER = '/api/v3/order';
export const BINANCE_REST_ACCOUNT = '/api/v3/account';
export const BINANCE_REST_TICKER = '/api/v3/ticker/price';
export const BINANCE_REST_EXCHANGE_INFO = '/api/v3/exchangeInfo';

// --- Binance WebSocket ---
export const BINANCE_WS_BASE = 'wss://stream.binance.com:9443/ws';

// --- Signal Types ---
export const SignalType = Object.freeze({
    LONG_ENTRY: 'LONG_ENTRY',
    SHORT_ENTRY: 'SHORT_ENTRY',
    LONG_EXIT: 'LONG_EXIT',
    SHORT_EXIT: 'SHORT_EXIT',
});

// --- Order Types ---
export const OrderType = Object.freeze({
    MARKET: 'MARKET',
    LIMIT: 'LIMIT',
    STOP_LOSS_LIMIT: 'STOP_LOSS_LIMIT',
});

// --- Order Side ---
export const OrderSide = Object.freeze({
    BUY: 'BUY',
    SELL: 'SELL',
});

// --- Alert Types (Notifications) ---
export const AlertType = Object.freeze({
    ORDER_FILLED: 'ORDER_FILLED',
    STOP_LOSS_HIT: 'STOP_LOSS_HIT',
    KILL_SWITCH_ACTIVATED: 'KILL_SWITCH_ACTIVATED',
    DAILY_PNL_SUMMARY: 'DAILY_PNL_SUMMARY',
    SIGNAL_DETECTED: 'SIGNAL_DETECTED',
    SIGNAL_REJECTED: 'SIGNAL_REJECTED',
});

// --- Risk Results ---
export const RiskDecision = Object.freeze({
    APPROVED: 'APPROVED',
    REJECTED: 'REJECTED',
});

// --- Time ---
export const MS_PER_DAY = 86_400_000;
