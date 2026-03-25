---
name: risk-firewall
description: Intercepts all trade signals and enforces position sizing (1-2% risk) and a hard daily drawdown limit with kill-switch
user-invocable: true
---

# Risk Firewall

Mandatory middleware that evaluates every inbound trade signal. No signal may bypass this skill.

## Usage

This module is imported by the orchestrator. For manual inspection:

```bash
node {baseDir}/scripts/firewall.mjs --test
```

## Rules Enforced

1. **Position Sizing**: `riskAmount = balance × RISK_PER_TRADE_PCT / 100`. Position size = `riskAmount / |entryPrice − stopLoss|`.
2. **Daily Drawdown Limit**: Tracks cumulative realized + unrealized P&L. If drawdown reaches `MAX_DAILY_DRAWDOWN_PCT`, the kill-switch activates.
3. **Kill Switch**: Emits a `SHUTDOWN` event to the orchestrator, which tears down all WS connections and notifies via `/notification-router`.

## Output

Returns a `RiskResult` JSON object: `{ decision, adjustedPositionSize, stopLossPrice, takeProfitPrice, riskAmount, reason }`.

## Important

- If `decision === 'REJECTED'`, the signal is **dropped** and logged. No order is placed.
- This module does **NOT** access Binance API keys.
