---
name: signal-scanner
description: Scans Binance markets via WebSocket for volume-confirmed momentum breakout entry/exit signals
user-invocable: true
---

# Signal Scanner

Monitors Binance kline (candlestick) WebSocket streams for configured symbols and detects volume-confirmed momentum breakouts.

## Usage

Run the scanner script to start streaming market data and emitting signals:

```bash
node {baseDir}/scripts/scanner.mjs
```

## What It Does

1. Connects to Binance kline WebSocket for each symbol in the `SYMBOLS` env var.
2. Maintains a rolling window of closed candles (lookback period from `BREAKOUT_LOOKBACK`).  
3. Detects **LONG_ENTRY** when price closes above the N-period high AND volume exceeds `VOLUME_MULTIPLIER × avgVolume`.
4. Detects **SHORT_ENTRY** on the inverse condition.
5. Monitors RSI for exit divergence signals.
6. Outputs structured JSON `Signal` objects to stdout.

## Important

- This skill does **NOT** execute trades. Signals must pass through the `/risk-firewall` before reaching `/order-executor`.
- API keys are **never** read or used by this module.
- The scanner runs as a long-lived process; it does not terminate on its own.
