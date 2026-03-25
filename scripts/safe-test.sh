#!/usr/bin/env bash
set -euo pipefail

BASE_DIR="$(cd "$(dirname "$0")/.." && pwd)"
STATE_FILE="$BASE_DIR/data/state.json"
BACKUP_FILE="$BASE_DIR/data/state.json.bak.$(date +%s)"

if [[ -f "$STATE_FILE" ]]; then
  cp "$STATE_FILE" "$BACKUP_FILE"
fi

cleanup() {
  if [[ -f "$BACKUP_FILE" ]]; then
    cp "$BACKUP_FILE" "$STATE_FILE"
    rm -f "$BACKUP_FILE"
  fi
}
trap cleanup EXIT

cd "$BASE_DIR"
npm run test
