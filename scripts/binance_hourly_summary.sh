#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="/root/.openclaw/workspace/binance-bot-trader/Binance bot trader"
CHAT_ID="6549052358"

cd "$PROJECT_DIR"

SUMMARY=$(node scripts/status-summary.mjs)
TIME=$(date '+%Y-%m-%d %H:%M:%S %Z')

MSG="📊 Binance Paper Bot Hourly Update\n$TIME\n\n$SUMMARY"

openclaw message send --channel telegram --target "$CHAT_ID" --message "$MSG" >/dev/null
