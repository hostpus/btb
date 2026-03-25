import fs from 'fs';
import path from 'path';

const base = path.resolve(process.cwd());
const statePath = path.join(base, 'data', 'state.json');
const setupLearningPath = path.join(base, 'data', 'setup-learning.json');
const pm2LogPath = '/root/.pm2/logs/binance-bot-trader-out.log';

function fmt(n) {
  return Number(n || 0).toFixed(2);
}

if (!fs.existsSync(statePath)) {
  console.log('No state file yet.');
  process.exit(0);
}

const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));

const active = state.activePositions ? Object.values(state.activePositions) : [];
const trades = Array.isArray(state.tradeLog) ? state.tradeLog.filter(t => Number.isFinite(Number(t.pnl))) : [];
const wins = trades.filter(t => Number(t.pnl) > 0);
const losses = trades.filter(t => Number(t.pnl) < 0);
const grossWin = wins.reduce((a, t) => a + Number(t.pnl), 0);
const grossLossAbs = Math.abs(losses.reduce((a, t) => a + Number(t.pnl), 0));
const avgWin = wins.length ? grossWin / wins.length : 0;
const avgLossAbs = losses.length ? grossLossAbs / losses.length : 0;
const winRate = trades.length ? (wins.length / trades.length) * 100 : 0;
const expectancy = trades.length ? (trades.reduce((a, t) => a + Number(t.pnl), 0) / trades.length) : 0;
const profitFactor = grossLossAbs > 0 ? grossWin / grossLossAbs : (grossWin > 0 ? Infinity : 0);

let setupStats = { buckets: 0, bad: 0, weak: 0, strong: 0 };
if (fs.existsSync(setupLearningPath)) {
  try {
    const sl = JSON.parse(fs.readFileSync(setupLearningPath, 'utf8'));
    const rows = Object.values(sl.setups || {});
    setupStats.buckets = rows.length;
    for (const r of rows) {
      const tradesN = Number(r.trades || 0);
      const avg = tradesN > 0 ? Number(r.pnl || 0) / tradesN : 0;
      const wr = tradesN > 0 ? (Number(r.wins || 0) / tradesN) * 100 : 0;
      if (tradesN >= 8 && (avg < -8 || wr < 30)) setupStats.bad += 1;
      else if (tradesN >= 8 && (avg < -2 || wr < 40)) setupStats.weak += 1;
      else if (tradesN >= 8 && (avg > 6 && wr > 55)) setupStats.strong += 1;
    }
  } catch {}
}

let gateRecent = {
  newsBlocks: 0,
  patternBlocks: 0,
  iqBlocks: 0,
  iqPass: 0,
  setupDownweights: 0,
};
if (fs.existsSync(pm2LogPath)) {
  try {
    const lines = fs.readFileSync(pm2LogPath, 'utf8').trim().split('\n').slice(-3000);
    for (const ln of lines) {
      if (ln.includes('Blocked by news gate')) gateRecent.newsBlocks += 1;
      if (ln.includes('Blocked by pattern engine')) gateRecent.patternBlocks += 1;
      if (ln.includes('Blocked by intelligence score')) gateRecent.iqBlocks += 1;
      if (ln.includes('Intelligence gate passed')) gateRecent.iqPass += 1;
      if (ln.includes('Setup learning downweight applied')) gateRecent.setupDownweights += 1;
    }
  } catch {}
}

console.log('=== Binance Paper Bot Status ===');
console.log('Day:', state.dayDate || 'n/a');
console.log('Portfolio:', `$${fmt(state.portfolioBalance)}`);
console.log('Daily PnL:', `$${fmt(state.dailyPnL)}`);
console.log('Kill switch:', state.killSwitch ? 'ON' : 'OFF');
console.log('Open positions:', active.length);
console.log('Trades today:', trades.length, `(W:${wins.length} L:${losses.length})`);
console.log('Win rate:', `${winRate.toFixed(1)}%`);
console.log('Expectancy/trade:', `$${fmt(expectancy)}`);
console.log('Avg win / loss:', `$${fmt(avgWin)} / -$${fmt(avgLossAbs)}`);
console.log('Profit factor:', Number.isFinite(profitFactor) ? profitFactor.toFixed(2) : '∞');
console.log('Recent gate blocks:', `news=${gateRecent.newsBlocks}, pattern=${gateRecent.patternBlocks}, iq=${gateRecent.iqBlocks}`);
console.log('Recent gate passes:', `iq=${gateRecent.iqPass}, setup-downweights=${gateRecent.setupDownweights}`);
console.log('Setup learning:', `buckets=${setupStats.buckets}, bad=${setupStats.bad}, weak=${setupStats.weak}, strong=${setupStats.strong}`);

if (active.length) {
  for (const p of active) {
    console.log(`- ${p.symbol || 'UNK'} ${p.side || ''} qty=${p.size ?? p.quantity ?? 'n/a'} entry=${p.entryPrice ?? 'n/a'} stop=${p.stopLoss ?? 'n/a'}`);
  }
}
