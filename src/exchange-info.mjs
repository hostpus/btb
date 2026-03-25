// ============================================================
// exchange-info.mjs — Binance Exchange Info cache
// Fetches symbol filters (LOT_SIZE, PRICE_FILTER, MIN_NOTIONAL)
// and provides rounding utilities for quantity/price.
// ============================================================

import { BINANCE_REST_BASE, BINANCE_REST_EXCHANGE_INFO } from './constants.mjs';
import logger from './logger.mjs';

/**
 * @typedef {Object} SymbolFilters
 * @property {string}  symbol
 * @property {string}  status
 * @property {string}  baseAsset
 * @property {string}  quoteAsset
 * @property {number}  stepSize       - LOT_SIZE step (qty precision)
 * @property {number}  minQty         - LOT_SIZE minimum
 * @property {number}  maxQty         - LOT_SIZE maximum
 * @property {number}  tickSize       - PRICE_FILTER tick (price precision)
 * @property {number}  minPrice       - PRICE_FILTER minimum
 * @property {number}  maxPrice       - PRICE_FILTER maximum
 * @property {number}  minNotional    - MIN_NOTIONAL (or NOTIONAL) value
 * @property {number}  qtyPrecision   - number of decimals for quantity
 * @property {number}  pricePrecision - number of decimals for price
 */

/** @type {Map<string, SymbolFilters>} */
const cache = new Map();
let lastFetch = 0;
const CACHE_TTL_MS = 3_600_000; // 1 hour

/**
 * Count the number of decimal places in a step/tick size.
 * e.g. 0.001 → 3, 0.01000000 → 2, 1.0 → 0
 * @param {number} step
 * @returns {number}
 */
function countDecimals(step) {
    if (step >= 1) return 0;
    const str = step.toFixed(10).replace(/0+$/, '');
    const idx = str.indexOf('.');
    return idx < 0 ? 0 : str.length - idx - 1;
}

/**
 * Round a value DOWN to the nearest stepSize.
 * Binance requires floor rounding for quantities.
 * @param {number} value
 * @param {number} step
 * @param {number} precision
 * @returns {number}
 */
export function floorToStep(value, step, precision) {
    const floored = Math.floor(value / step) * step;
    return parseFloat(floored.toFixed(precision));
}

/**
 * Round a price to the nearest tickSize.
 * @param {number} value
 * @param {number} tick
 * @param {number} precision
 * @returns {number}
 */
export function roundToTick(value, tick, precision) {
    const rounded = Math.round(value / tick) * tick;
    return parseFloat(rounded.toFixed(precision));
}

/**
 * Fetch exchange info from Binance and populate the cache.
 * @param {string[]} [symbols] - Optional list of symbols to fetch. If empty, fetches all.
 * @param {string}   [apiKey]  - Optional API key for authenticated requests.
 */
export async function fetchExchangeInfo(symbols, apiKey) {
    const now = Date.now();
    if (cache.size > 0 && now - lastFetch < CACHE_TTL_MS) {
        logger.debug('Exchange info cache still valid — skipping fetch');
        return;
    }

    let url = `${BINANCE_REST_BASE}${BINANCE_REST_EXCHANGE_INFO}`;
    if (symbols && symbols.length > 0) {
        // Use the symbols parameter to reduce response size
        const syms = JSON.stringify(symbols);
        url += `?symbols=${encodeURIComponent(syms)}`;
    }

    logger.info({ url }, 'Fetching exchange info from Binance');

    try {
        const headers = {};
        if (apiKey) headers['X-MBX-APIKEY'] = apiKey;

        const res = await fetch(url, { headers });
        if (!res.ok) {
            throw new Error(`Exchange info fetch failed: ${res.status} ${res.statusText}`);
        }

        const data = await res.json();

        for (const sym of data.symbols) {
            const lotSize = sym.filters.find((f) => f.filterType === 'LOT_SIZE');
            const priceFilter = sym.filters.find((f) => f.filterType === 'PRICE_FILTER');
            const minNotional = sym.filters.find((f) => f.filterType === 'MIN_NOTIONAL' || f.filterType === 'NOTIONAL');

            const stepSize = parseFloat(lotSize?.stepSize ?? '0.00000001');
            const tickSize = parseFloat(priceFilter?.tickSize ?? '0.01');

            /** @type {SymbolFilters} */
            const filters = {
                symbol: sym.symbol,
                status: sym.status,
                baseAsset: sym.baseAsset,
                quoteAsset: sym.quoteAsset,
                stepSize,
                minQty: parseFloat(lotSize?.minQty ?? '0'),
                maxQty: parseFloat(lotSize?.maxQty ?? '9999999'),
                tickSize,
                minPrice: parseFloat(priceFilter?.minPrice ?? '0'),
                maxPrice: parseFloat(priceFilter?.maxPrice ?? '9999999'),
                minNotional: parseFloat(minNotional?.minNotional ?? minNotional?.notional ?? '10'),
                qtyPrecision: countDecimals(stepSize),
                pricePrecision: countDecimals(tickSize),
            };

            cache.set(sym.symbol, filters);
        }

        lastFetch = now;
        logger.info({ symbolsLoaded: cache.size }, 'Exchange info cached');

    } catch (err) {
        logger.error({ err: err.message }, 'Failed to fetch exchange info');
        throw err;
    }
}

/**
 * Get cached filters for a symbol.
 * @param {string} symbol
 * @returns {SymbolFilters | undefined}
 */
export function getSymbolFilters(symbol) {
    return cache.get(symbol);
}

/**
 * Adjust a quantity to conform to a symbol's LOT_SIZE filter.
 * Floors to the nearest stepSize and validates against min/max.
 * @param {string} symbol
 * @param {number} rawQty
 * @returns {{ valid: boolean, qty: number, reason?: string }}
 */
export function adjustQuantity(symbol, rawQty) {
    const filters = cache.get(symbol);
    if (!filters) {
        return { valid: true, qty: rawQty, reason: 'No filters cached — using raw quantity' };
    }

    const qty = floorToStep(rawQty, filters.stepSize, filters.qtyPrecision);

    if (qty < filters.minQty) {
        return { valid: false, qty: 0, reason: `Adjusted qty ${qty} < minQty ${filters.minQty}` };
    }
    if (qty > filters.maxQty) {
        return { valid: false, qty: 0, reason: `Adjusted qty ${qty} > maxQty ${filters.maxQty}` };
    }

    return { valid: true, qty };
}

/**
 * Adjust a price to conform to a symbol's PRICE_FILTER.
 * Rounds to the nearest tickSize.
 * @param {string} symbol
 * @param {number} rawPrice
 * @returns {number}
 */
export function adjustPrice(symbol, rawPrice) {
    const filters = cache.get(symbol);
    if (!filters) return rawPrice;
    return roundToTick(rawPrice, filters.tickSize, filters.pricePrecision);
}

/**
 * Validate that a notional value meets the MIN_NOTIONAL requirement.
 * @param {string} symbol
 * @param {number} qty
 * @param {number} price
 * @returns {{ valid: boolean, reason?: string }}
 */
export function validateMinNotional(symbol, qty, price) {
    const filters = cache.get(symbol);
    if (!filters) return { valid: true };

    const notional = qty * price;
    if (notional < filters.minNotional) {
        return { valid: false, reason: `Notional $${notional.toFixed(2)} < minNotional $${filters.minNotional}` };
    }
    return { valid: true };
}

/**
 * Provide synthetic/default filters for dry-run testing.
 * @param {string[]} symbols
 */
export function loadDryRunFilters(symbols) {
    for (const symbol of symbols) {
        if (!cache.has(symbol)) {
            cache.set(symbol, {
                symbol,
                status: 'TRADING',
                baseAsset: symbol.replace('USDT', ''),
                quoteAsset: 'USDT',
                stepSize: 0.00001,
                minQty: 0.00001,
                maxQty: 9999999,
                tickSize: 0.01,
                minPrice: 0.01,
                maxPrice: 9999999,
                minNotional: 10,
                qtyPrecision: 5,
                pricePrecision: 2,
            });
        }
    }
    logger.info({ symbols }, 'Loaded dry-run symbol filters');
}
