---
name: notification-router
description: Routes real-time execution alerts, stop-loss triggers, and daily P&L summaries to Telegram
user-invocable: true
---

# Notification Router

Pushes trading events to your connected Telegram bot in real time.

## Usage

For a standalone test message:

```bash
node {baseDir}/scripts/notifier.mjs --test
```

## Alert Types

| Alert | Trigger |
|-------|---------|
| 🟢 `ORDER_FILLED` | An order was executed on Binance |
| 🔴 `STOP_LOSS_HIT` | A stop-loss order was triggered |
| 🛑 `KILL_SWITCH_ACTIVATED` | Daily drawdown limit breached — trading halted |
| 📊 `DAILY_PNL_SUMMARY` | End-of-day P&L report |
| 📡 `SIGNAL_DETECTED` | A new breakout signal was identified |
| ⛔ `SIGNAL_REJECTED` | Risk firewall rejected a signal |

## Message Format

Messages are Markdown-formatted with emoji indicators and key trade details (symbol, size, price, P&L).

## Important

- Telegram bot token and chat ID are loaded from environment variables.
- This module does **NOT** access Binance trading credentials.
