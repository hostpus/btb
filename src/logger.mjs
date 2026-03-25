// ============================================================
// logger.mjs — Structured logger (pino) singleton
// ============================================================

import pino from 'pino';

/**
 * Creates the application-wide logger.
 * Log level is set from LOG_LEVEL env var (default: 'info').
 * Uses pino-pretty in development for readability.
 */
const logger = pino({
    level: process.env.LOG_LEVEL ?? 'info',
    transport:
        process.env.NODE_ENV !== 'production'
            ? { target: 'pino-pretty', options: { colorize: true, translateTime: 'SYS:HH:MM:ss.l' } }
            : undefined,
});

export default logger;
