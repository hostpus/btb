import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import logger from './logger.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = resolve(__dirname, '..', 'data');
const FILE = resolve(DATA_DIR, 'setup-learning.json');

function keyOf(ctx = {}) {
    const symbol = String(ctx.symbol || 'UNK').toUpperCase();
    const session = String(ctx.session || 'UNKNOWN').toUpperCase().replace(/\s+/g, '_');
    const regime = String(ctx.regime || 'UNKNOWN').toUpperCase();
    return `${symbol}|${session}|${regime}`;
}

export class SetupLearner {
    constructor({ minTrades = 8 } = {}) {
        this.minTrades = minTrades;
        if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
        this.state = this.load();
    }

    load() {
        try {
            if (existsSync(FILE)) return JSON.parse(readFileSync(FILE, 'utf8'));
        } catch (err) {
            logger.warn({ err: err.message }, 'Setup learner load failed, starting fresh');
        }
        return { setups: {}, updatedAt: Date.now() };
    }

    save() {
        this.state.updatedAt = Date.now();
        writeFileSync(FILE, JSON.stringify(this.state, null, 2), 'utf8');
    }

    record(ctx, pnl) {
        const k = keyOf(ctx);
        const row = this.state.setups[k] || { trades: 0, wins: 0, losses: 0, pnl: 0 };
        row.trades += 1;
        if (pnl > 0) row.wins += 1;
        if (pnl < 0) row.losses += 1;
        row.pnl += Number(pnl || 0);
        this.state.setups[k] = row;
        this.save();
        return row;
    }

    getProfile(ctx) {
        const k = keyOf(ctx);
        const row = this.state.setups[k] || { trades: 0, wins: 0, losses: 0, pnl: 0 };
        const avg = row.trades > 0 ? row.pnl / row.trades : 0;
        const winRate = row.trades > 0 ? (row.wins / row.trades) * 100 : 0;

        let weight = 1;
        let status = 'neutral';
        if (row.trades >= this.minTrades) {
            if (avg < -8 || winRate < 30) {
                weight = 0.55; status = 'bad';
            } else if (avg < -2 || winRate < 40) {
                weight = 0.75; status = 'weak';
            } else if (avg > 6 && winRate > 55) {
                weight = 1.1; status = 'strong';
            }
        }

        return { key: k, ...row, avg, winRate, weight, status };
    }
}
