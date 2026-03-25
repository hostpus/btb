// ============================================================
// notifier.mjs — Notification Router Skill runtime
// Pushes real-time alerts and daily P&L summaries to Telegram.
// ============================================================

import { AlertType } from '../../../src/constants.mjs';
import logger from '../../../src/logger.mjs';

const TELEGRAM_API = 'https://api.telegram.org';

export class NotificationRouter {
    /**
     * @param {object} opts
     * @param {string} opts.botToken
     * @param {string} opts.chatId
     * @param {boolean} [opts.dryRun=false]
     */
    constructor(opts) {
        this._botToken = opts.botToken;
        this._chatId = opts.chatId;
        this._dryRun = opts.dryRun ?? false;
        this._sendQueue = [];

        logger.info({ chatId: this._chatId, dryRun: this._dryRun }, 'Notification router initialized');
    }

    /**
     * Send a trading alert to Telegram.
     * @param {string} alertType - AlertType enum value
     * @param {object} payload   - Alert-specific data
     */
    async sendAlert(alertType, payload) {
        const message = this._formatMessage(alertType, payload);
        await this._sendTelegram(message);
    }

    /**
     * Send a daily P&L summary.
     * @param {import('../../../src/types.mjs').PnLSummary} summary
     */
    async sendDailySummary(summary) {
        const pnlEmoji = summary.netPnL >= 0 ? '🟢' : '🔴';
        const lines = [
            `📊 *Daily P&L Summary — ${summary.date}*`,
            ``,
            `${pnlEmoji} *Net P&L:* \`$${summary.netPnL.toFixed(2)}\``,
            `📈 *Trades:* ${summary.totalTrades}`,
            `✅ *Wins:* ${summary.winCount} | ❌ *Losses:* ${summary.lossCount}`,
            `🎯 *Win Rate:* ${(summary.winRate * 100).toFixed(1)}%`,
            `💰 *Gross Profit:* \`$${summary.grossProfit.toFixed(2)}\``,
            `💸 *Gross Loss:* \`$${summary.grossLoss.toFixed(2)}\``,
            `📉 *Max Drawdown:* \`$${summary.maxDrawdown.toFixed(2)}\``,
            `🏆 *Best Trade:* ${summary.bestTrade}`,
            `💀 *Worst Trade:* ${summary.worstTrade}`,
        ];

        await this._sendTelegram(lines.join('\n'));
    }

    /**
     * Send a kill-switch activation alert (high priority).
     * @param {object} data
     * @param {string} data.message
     * @param {number} data.dailyPnL
     * @param {number} data.drawdownPct
     * @param {number} data.portfolioBalance
     */
    async sendKillSwitchAlert(data) {
        const lines = [
            `🛑🛑🛑 *KILL SWITCH ACTIVATED* 🛑🛑🛑`,
            ``,
            `⚠️ ${data.message}`,
            ``,
            `📉 *Daily P&L:* \`$${data.dailyPnL.toFixed(2)}\``,
            `📊 *Drawdown:* \`${data.drawdownPct.toFixed(2)}%\``,
            `💰 *Remaining Balance:* \`$${data.portfolioBalance.toFixed(2)}\``,
            ``,
            `_All trading has been halted. Manual intervention required._`,
        ];

        await this._sendTelegram(lines.join('\n'));
    }

    // --------------------------------------------------------
    // Private
    // --------------------------------------------------------

    /**
     * Format an alert message based on type.
     * @param {string} alertType
     * @param {object} p - payload
     * @returns {string}
     */
    _formatMessage(alertType, p) {
        switch (alertType) {
            case AlertType.ORDER_FILLED:
                return [
                    `🟢 *Order Filled*`,
                    `*Symbol:* \`${p.symbol}\``,
                    `*Side:* ${p.side} | *Qty:* \`${p.quantity}\``,
                    `*Avg Price:* \`$${p.avgPrice?.toFixed(2) ?? 'N/A'}\``,
                    `*Order ID:* \`${p.orderId}\``,
                    p.isDryRun ? '🧪 _DRY RUN_' : '',
                ].filter(Boolean).join('\n');

            case AlertType.STOP_LOSS_HIT:
                return [
                    `🔴 *Stop-Loss Triggered*`,
                    `*Symbol:* \`${p.symbol}\``,
                    `*Stop Price:* \`$${p.stopPrice?.toFixed(2)}\``,
                    `*Loss:* \`$${p.loss?.toFixed(2)}\``,
                ].join('\n');

            case AlertType.SIGNAL_DETECTED:
                return [
                    `📡 *Signal Detected*`,
                    `*Type:* ${p.type} | *Symbol:* \`${p.symbol}\``,
                    `*Price:* \`$${p.price?.toFixed(2)}\``,
                    `*RSI:* \`${p.rsi?.toFixed(1)}\` | *Confidence:* \`${(p.confidence * 100).toFixed(0)}%\``,
                    `*Volume:* \`${p.volume?.toFixed(2)}\` (avg: \`${p.avgVolume?.toFixed(2)}\`)`,
                ].join('\n');

            case AlertType.SIGNAL_REJECTED:
                return [
                    `⛔ *Signal Rejected by Risk Firewall*`,
                    `*Symbol:* \`${p.signal?.symbol}\``,
                    `*Reason:* ${p.reason}`,
                ].join('\n');

            case AlertType.KILL_SWITCH_ACTIVATED:
                return `🛑 *Kill Switch Activated* — ${p.message}`;

            default:
                return `ℹ️ *Alert:* ${JSON.stringify(p)}`;
        }
    }

    /**
     * Send a message via Telegram Bot API.
     * @param {string} text - Markdown-formatted message
     */
    async _sendTelegram(text) {
        const url = `${TELEGRAM_API}/bot${this._botToken}/sendMessage`;
        const body = {
            chat_id: this._chatId,
            text,
            parse_mode: 'Markdown',
        };

        if (this._dryRun) {
            logger.info({ text }, '🧪 DRY RUN — Telegram message logged (not sent)');
            return;
        }

        try {
            const res = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            });

            if (!res.ok) {
                const err = await res.text();
                logger.error({ status: res.status, err }, '❌ Telegram API error');
            } else {
                logger.debug('Telegram message sent');
            }
        } catch (err) {
            logger.error({ err }, '❌ Failed to send Telegram message');
        }
    }
}

// --- CLI standalone mode ---
if (process.argv.includes('--test')) {
    const cfg = (await import('../../../src/config.mjs')).default;
    const notifier = new NotificationRouter({
        botToken: cfg.telegramBotToken,
        chatId: cfg.telegramChatId,
        dryRun: cfg.dryRun,
    });

    await notifier.sendAlert(AlertType.SIGNAL_DETECTED, {
        type: 'LONG_ENTRY', symbol: 'BTCUSDT', price: 50000,
        rsi: 55, confidence: 0.8, volume: 150, avgVolume: 75,
    });

    await notifier.sendDailySummary({
        date: new Date().toISOString().split('T')[0],
        totalTrades: 5, winCount: 3, lossCount: 2, winRate: 0.6,
        grossProfit: 450, grossLoss: -200, netPnL: 250,
        maxDrawdown: 200, bestTrade: 'BTCUSDT +$180', worstTrade: 'ETHUSDT -$120',
    });

    console.log('Test notifications sent.');
}
