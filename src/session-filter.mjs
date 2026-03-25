// ============================================================
// session-filter.mjs — Trading Session Filter
// Only allows new entries during high-volume trading windows.
// Configurable sessions with support for multiple windows per day.
//
// Default windows (UTC):
//   London open:    07:00 – 09:00
//   US/London:      13:00 – 17:00
//   Asian prime:    00:00 – 03:00
// ============================================================

import { EventEmitter } from 'events';
import logger from './logger.mjs';

/**
 * @typedef {Object} SessionWindow
 * @property {string} name     - Human-readable session name
 * @property {number} startHour - UTC hour start (0-23)
 * @property {number} startMin  - UTC minute start (0-59)
 * @property {number} endHour   - UTC hour end (0-23)
 * @property {number} endMin    - UTC minute end (0-59)
 */

const DEFAULT_SESSIONS = [
    { name: 'Asian Prime', startHour: 0, startMin: 0, endHour: 3, endMin: 0 },
    { name: 'London Open', startHour: 7, startMin: 0, endHour: 9, endMin: 0 },
    { name: 'US/London Overlap', startHour: 13, startMin: 0, endHour: 17, endMin: 0 },
];

export class SessionFilter extends EventEmitter {
    /**
     * @param {object} opts
     * @param {SessionWindow[]} [opts.sessions]      - Custom session windows
     * @param {boolean}         [opts.enabled=true]   - Enable/disable the filter
     * @param {number}          [opts.flattenHour=22] - Hour (UTC) to force-close all positions
     * @param {number}          [opts.flattenMin=0]   - Minute (UTC) for force-close
     */
    constructor(opts = {}) {
        super();
        this.sessions = opts.sessions ?? DEFAULT_SESSIONS;
        this.enabled = opts.enabled !== false;
        this.flattenHour = opts.flattenHour ?? 22;
        this.flattenMin = opts.flattenMin ?? 0;

        /** @type {NodeJS.Timeout | null} */
        this._flattenTimer = null;
        this._flattenCheckInterval = null;

        logger.info({
            sessions: this.sessions.map(s => `${s.name}: ${pad(s.startHour)}:${pad(s.startMin)}–${pad(s.endHour)}:${pad(s.endMin)} UTC`),
            flattenAt: `${pad(this.flattenHour)}:${pad(this.flattenMin)} UTC`,
            enabled: this.enabled,
        }, '⏰ Session filter initialized');
    }

    /**
     * Check if currently inside an active trading session.
     * @param {Date} [now] - Optional override for testing
     * @returns {{ allowed: boolean, currentSession: string | null, nextSession: string | null, minutesUntilNext: number }}
     */
    isSessionActive(now) {
        if (!this.enabled) {
            return { allowed: true, currentSession: 'DISABLED', nextSession: null, minutesUntilNext: 0 };
        }

        const d = now ?? new Date();
        const currentMinutes = d.getUTCHours() * 60 + d.getUTCMinutes();

        // Check each session window
        for (const session of this.sessions) {
            const start = session.startHour * 60 + session.startMin;
            const end = session.endHour * 60 + session.endMin;

            if (start < end) {
                // Normal window (e.g., 07:00 – 09:00)
                if (currentMinutes >= start && currentMinutes < end) {
                    return { allowed: true, currentSession: session.name, nextSession: null, minutesUntilNext: 0 };
                }
            } else {
                // Wraps midnight (e.g., 22:00 – 03:00)
                if (currentMinutes >= start || currentMinutes < end) {
                    return { allowed: true, currentSession: session.name, nextSession: null, minutesUntilNext: 0 };
                }
            }
        }

        // Not in any session — find next one
        const sortedSessions = [...this.sessions].sort((a, b) => {
            const aStart = a.startHour * 60 + a.startMin;
            const bStart = b.startHour * 60 + b.startMin;
            return aStart - bStart;
        });

        let nextSession = null;
        let minutesUntilNext = Infinity;

        for (const session of sortedSessions) {
            const start = session.startHour * 60 + session.startMin;
            let diff = start - currentMinutes;
            if (diff <= 0) diff += 1440; // wrap to next day
            if (diff < minutesUntilNext) {
                minutesUntilNext = diff;
                nextSession = session.name;
            }
        }

        return { allowed: false, currentSession: null, nextSession, minutesUntilNext };
    }

    /**
     * Gate an entry signal — block if outside trading hours.
     * @param {string} signalType - 'LONG_ENTRY', 'SHORT_ENTRY', etc.
     * @param {Date}   [now]
     * @returns {{ allowed: boolean, reason: string }}
     */
    checkEntry(signalType, now) {
        // Always allow exit signals
        if (signalType.includes('EXIT')) {
            return { allowed: true, reason: 'Exit signals always allowed' };
        }

        const session = this.isSessionActive(now);
        if (session.allowed) {
            return { allowed: true, reason: `Inside ${session.currentSession} session` };
        }

        return {
            allowed: false,
            reason: `Outside trading hours. Next: ${session.nextSession} in ${session.minutesUntilNext} min`,
        };
    }

    /**
     * Check if it's time to auto-flatten.
     * @param {Date} [now]
     * @returns {boolean}
     */
    isFlattenTime(now) {
        const d = now ?? new Date();
        return d.getUTCHours() === this.flattenHour && d.getUTCMinutes() === this.flattenMin;
    }

    /**
     * Start the auto-flatten timer.
     * Emits 'flatten' event at the configured time each day.
     * @param {Function} [flattenCallback] - Optional callback to execute on flatten
     */
    startFlattenTimer(flattenCallback) {
        // Check every 30 seconds
        let lastFlattenDate = '';

        this._flattenCheckInterval = setInterval(() => {
            const now = new Date();
            const today = now.toISOString().split('T')[0];

            if (this.isFlattenTime(now) && lastFlattenDate !== today) {
                lastFlattenDate = today;
                logger.warn({
                    time: `${pad(this.flattenHour)}:${pad(this.flattenMin)} UTC`,
                }, '🔔 AUTO-FLATTEN: Closing all positions for end of day');

                this.emit('flatten', { timestamp: now, reason: 'End of day auto-flatten' });

                if (flattenCallback) {
                    try { flattenCallback(); } catch (err) {
                        logger.error({ err }, 'Flatten callback error');
                    }
                }
            }
        }, 30000);

        logger.info({
            flattenAt: `${pad(this.flattenHour)}:${pad(this.flattenMin)} UTC`,
        }, '⏰ Auto-flatten timer started');
    }

    /**
     * Stop the flatten timer.
     */
    stopFlattenTimer() {
        if (this._flattenCheckInterval) {
            clearInterval(this._flattenCheckInterval);
            this._flattenCheckInterval = null;
        }
    }

    /**
     * Get a formatted schedule for display.
     * @returns {string[]}
     */
    getSchedule() {
        const lines = this.sessions.map(s =>
            `${s.name}: ${pad(s.startHour)}:${pad(s.startMin)} – ${pad(s.endHour)}:${pad(s.endMin)} UTC`
        );
        lines.push(`Auto-flatten: ${pad(this.flattenHour)}:${pad(this.flattenMin)} UTC`);
        return lines;
    }

    /**
     * Update sessions dynamically.
     * @param {SessionWindow[]} sessions
     */
    setSessions(sessions) {
        this.sessions = sessions;
        logger.info({ sessions: this.getSchedule() }, 'Sessions updated');
    }
}

function pad(n) {
    return String(n).padStart(2, '0');
}
