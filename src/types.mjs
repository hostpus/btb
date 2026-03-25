// ============================================================
// types.mjs — JSDoc typedefs for the trading pipeline
// Provides IDE autocompletion + self-documenting contracts.
// ============================================================

/**
 * @typedef {Object} AppConfig
 * @property {string}   binanceApiKey
 * @property {string}   binanceApiSecret
 * @property {string}   telegramBotToken
 * @property {string}   telegramChatId
 * @property {number}   riskPerTradePct
 * @property {number}   maxDailyDrawdownPct
 * @property {boolean}  dryRun
 * @property {string[]} symbols
 * @property {string}   klineInterval
 * @property {number}   breakoutLookback
 * @property {number}   volumeMultiplier
 * @property {number}   rsiOverbought
 * @property {number}   rsiOversold
 * @property {string}   logLevel
 */

/**
 * @typedef {Object} Candle
 * @property {number} openTime
 * @property {number} open
 * @property {number} high
 * @property {number} low
 * @property {number} close
 * @property {number} volume
 * @property {number} closeTime
 * @property {boolean} isFinal
 */

/**
 * @typedef {Object} Signal
 * @property {string}  type        - SignalType enum value
 * @property {string}  symbol      - e.g. 'BTCUSDT'
 * @property {number}  price       - trigger price
 * @property {number}  stopLoss    - suggested stop-loss
 * @property {number}  confidence  - 0–1 score
 * @property {number}  volume      - triggering volume
 * @property {number}  avgVolume   - rolling average volume
 * @property {number}  rsi         - current RSI value
 * @property {number}  timestamp   - epoch ms
 */

/**
 * @typedef {Object} RiskResult
 * @property {string}  decision           - RiskDecision enum
 * @property {number}  adjustedPositionSize
 * @property {number}  stopLossPrice
 * @property {number}  takeProfitPrice
 * @property {number}  riskAmount          - dollar risk for this trade
 * @property {string}  reason             - human-readable explanation
 * @property {Signal}  originalSignal
 */

/**
 * @typedef {Object} OrderRequest
 * @property {string} symbol
 * @property {string} side          - OrderSide enum
 * @property {string} type          - OrderType enum
 * @property {number} quantity
 * @property {number} [price]       - for LIMIT orders
 * @property {number} [stopPrice]   - for STOP_LOSS_LIMIT
 * @property {string} [timeInForce] - 'GTC' | 'IOC' | 'FOK'
 */

/**
 * @typedef {Object} OrderResponse
 * @property {string}  orderId
 * @property {string}  symbol
 * @property {string}  status
 * @property {number}  executedQty
 * @property {number}  avgPrice
 * @property {number}  timestamp
 * @property {boolean} isDryRun
 */

/**
 * @typedef {Object} PnLSummary
 * @property {string}  date          - ISO date string
 * @property {number}  totalTrades
 * @property {number}  winCount
 * @property {number}  lossCount
 * @property {number}  winRate       - 0–1
 * @property {number}  grossProfit
 * @property {number}  grossLoss
 * @property {number}  netPnL
 * @property {number}  maxDrawdown
 * @property {string}  bestTrade     - symbol + pnl
 * @property {string}  worstTrade    - symbol + pnl
 */

export { };
