// ============================================================
// metrics.mjs — Prometheus-compatible metrics with HTTP endpoint
// Exposes latency, equity curve, signal frequency, fill rates,
// and risk metrics for Grafana dashboards.
// ============================================================

import { createServer } from 'http';
import logger from './logger.mjs';

/**
 * Lightweight Prometheus metric types.
 * We avoid the prom-client dependency to keep the bot zero-dependency
 * beyond what's already in package.json.
 */

class Counter {
    constructor(name, help) {
        this.name = name; this.help = help;
        this._values = new Map(); // label-key → value
    }
    inc(labels = {}, val = 1) {
        const key = labelKey(labels);
        this._values.set(key, (this._values.get(key) ?? 0) + val);
    }
    serialize() {
        let out = `# HELP ${this.name} ${this.help}\n# TYPE ${this.name} counter\n`;
        for (const [key, val] of this._values) {
            out += `${this.name}${key} ${val}\n`;
        }
        return out;
    }
}

class Gauge {
    constructor(name, help) {
        this.name = name; this.help = help;
        this._values = new Map();
    }
    set(labels = {}, val) {
        this._values.set(labelKey(labels), val);
    }
    inc(labels = {}, val = 1) {
        const key = labelKey(labels);
        this._values.set(key, (this._values.get(key) ?? 0) + val);
    }
    serialize() {
        let out = `# HELP ${this.name} ${this.help}\n# TYPE ${this.name} gauge\n`;
        for (const [key, val] of this._values) {
            out += `${this.name}${key} ${val}\n`;
        }
        return out;
    }
}

class Histogram {
    constructor(name, help, buckets = [0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 5]) {
        this.name = name; this.help = help;
        this.buckets = buckets;
        this._values = []; // raw observations
    }
    observe(val) {
        this._values.push(val);
    }
    serialize() {
        let out = `# HELP ${this.name} ${this.help}\n# TYPE ${this.name} histogram\n`;
        const sorted = [...this._values].sort((a, b) => a - b);
        for (const bucket of this.buckets) {
            const count = sorted.filter(v => v <= bucket).length;
            out += `${this.name}_bucket{le="${bucket}"} ${count}\n`;
        }
        out += `${this.name}_bucket{le="+Inf"} ${this._values.length}\n`;
        out += `${this.name}_sum ${this._values.reduce((a, b) => a + b, 0)}\n`;
        out += `${this.name}_count ${this._values.length}\n`;
        return out;
    }
}

function labelKey(labels) {
    const entries = Object.entries(labels);
    if (entries.length === 0) return '';
    return '{' + entries.map(([k, v]) => `${k}="${v}"`).join(',') + '}';
}

// ============================================================
// Metric definitions
// ============================================================

export const metrics = {
    // --- Signals ---
    signalsTotal: new Counter('bot_signals_total', 'Total signals detected'),
    signalsApproved: new Counter('bot_signals_approved', 'Signals approved by risk firewall'),
    signalsRejected: new Counter('bot_signals_rejected', 'Signals rejected by risk firewall'),
    signalsMtfBlocked: new Counter('bot_signals_mtf_blocked', 'Signals blocked by MTF filter'),

    // --- Orders ---
    ordersTotal: new Counter('bot_orders_total', 'Total orders placed'),
    ordersFailed: new Counter('bot_orders_failed', 'Orders that failed'),

    // --- P&L ---
    portfolioBalance: new Gauge('bot_portfolio_balance', 'Current portfolio balance'),
    dailyPnL: new Gauge('bot_daily_pnl', 'Daily P&L'),
    totalPnL: new Gauge('bot_total_pnl', 'Total P&L since start'),

    // --- Latency ---
    orderLatency: new Histogram('bot_order_latency_seconds', 'Order execution latency',
        [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 5]),
    wsLatency: new Histogram('bot_ws_latency_seconds', 'WebSocket message processing latency',
        [0.0001, 0.0005, 0.001, 0.005, 0.01, 0.05]),

    // --- Risk ---
    drawdownPct: new Gauge('bot_drawdown_pct', 'Current drawdown percentage'),
    killSwitchActive: new Gauge('bot_kill_switch_active', 'Kill switch status (0/1)'),
    activePositions: new Gauge('bot_active_positions', 'Number of active positions'),

    // --- Rate Limiting ---
    apiWeightUsed: new Gauge('bot_api_weight_used', 'Current API weight used'),
    rateLimitDelays: new Counter('bot_rate_limit_delays', 'Times rate limiter delayed a request'),

    // --- Slippage ---
    slippageBps: new Gauge('bot_slippage_bps', 'Latest slippage in basis points'),

    // --- Uptime ---
    uptimeSeconds: new Gauge('bot_uptime_seconds', 'Bot uptime in seconds'),
};

const startTime = Date.now();

/**
 * Start the Prometheus metrics HTTP server.
 * @param {number} port - Default 9090
 */
export function startMetricsServer(port = 9090) {
    const server = createServer((req, res) => {
        if (req.url === '/metrics') {
            metrics.uptimeSeconds.set({}, (Date.now() - startTime) / 1000);

            let body = '';
            for (const metric of Object.values(metrics)) {
                body += metric.serialize() + '\n';
            }

            res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end(body);
        } else if (req.url === '/health') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ status: 'ok', uptime: (Date.now() - startTime) / 1000 }));
        } else {
            res.writeHead(404);
            res.end('Not found');
        }
    });

    server.listen(port, () => {
        logger.info({ port, metricsUrl: `http://localhost:${port}/metrics` }, '📊 Metrics server started');
    });

    return server;
}
