---
name: order-executor
description: Signs and routes orders to Binance API. API keys are sandboxed in local env vars and never exposed to the agent.
user-invocable: true
---

# Order Executor

Handles the secure signing and submission of orders to the Binance REST API.

## Usage

This module is invoked by the orchestrator after a signal passes the `/risk-firewall`.

```bash
node {baseDir}/scripts/executor.mjs --test
```

## Capabilities

1. **HMAC-SHA256 Signing**: Uses Node.js built-in `crypto` to sign request payloads.
2. **Order Types**: `MARKET`, `LIMIT`, `STOP_LOSS_LIMIT`.
3. **Dry-Run Mode**: When `DRY_RUN=true`, logs the full request but does **not** hit Binance. Returns a synthetic response.
4. **Retry Logic**: Exponential backoff for transient errors (429, 5xx). Immediate abort on auth errors.
5. **Rate-Limit Awareness**: Reads `X-MBX-USED-WEIGHT` response headers to stay within Binance limits.

## Security

- **API keys are loaded exclusively from `process.env`** — they are never serialized, logged, or passed to the LLM context.
- This module is the **only** component that touches Binance credentials.
