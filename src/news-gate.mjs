import logger from './logger.mjs';

const DEFAULT_FEED = 'https://nfs.faireconomy.media/ff_calendar_thisweek.xml';

function parseTag(block, tag) {
    const m = block.match(new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, 'i'));
    if (!m) return '';
    const raw = String(m[1]).trim();
    const cdata = raw.match(/^<!\[CDATA\[([\s\S]*?)\]\]>$/i);
    return cdata ? String(cdata[1]).trim() : raw;
}

function parseImpact(raw) {
    const t = String(raw || '').toLowerCase();
    if (t.includes('high')) return 'HIGH';
    if (t.includes('medium')) return 'MEDIUM';
    if (t.includes('low')) return 'LOW';
    return 'UNKNOWN';
}

function impactAtLeast(impact, minImpact) {
    const rank = { UNKNOWN: 0, LOW: 1, MEDIUM: 2, HIGH: 3 };
    return (rank[impact] || 0) >= (rank[minImpact] || 0);
}

function parseDateTime(dateRaw, timeRaw) {
    // ForexFactory feed is generally in GMT. Treat as UTC for blocking safety.
    const s = `${dateRaw} ${timeRaw} UTC`.replace(/\s+/g, ' ').trim();
    const ts = Date.parse(s);
    return Number.isFinite(ts) ? ts : null;
}

function symbolCurrencies(symbol) {
    // For USDT pairs, quote risk is primarily USD macro.
    const s = String(symbol || '').toUpperCase();
    if (s.endsWith('USDT')) {
        return [s.replace('USDT', ''), 'USD'];
    }
    return [s];
}

export class NewsGate {
    constructor({
        enabled = true,
        feedUrl = DEFAULT_FEED,
        minImpact = 'HIGH',
        blockBeforeMin = 30,
        blockAfterMin = 20,
        mediumWindowMin = 45,
        mediumSizeMultiplier = 0.7,
        refreshMs = 15 * 60 * 1000,
    } = {}) {
        this.enabled = enabled;
        this.feedUrl = feedUrl;
        this.minImpact = String(minImpact || 'HIGH').toUpperCase();
        this.blockBeforeMin = blockBeforeMin;
        this.blockAfterMin = blockAfterMin;
        this.mediumWindowMin = mediumWindowMin;
        this.mediumSizeMultiplier = mediumSizeMultiplier;
        this.refreshMs = refreshMs;

        this.events = [];
        this.lastFetchAt = 0;
        this.lastError = null;
    }

    async refreshIfNeeded() {
        if (!this.enabled) return;
        const now = Date.now();
        if (now - this.lastFetchAt < this.refreshMs) return;
        this.lastFetchAt = now;

        try {
            const controller = new AbortController();
            const t = setTimeout(() => controller.abort(), 8000);
            const res = await fetch(this.feedUrl, {
                signal: controller.signal,
                headers: {
                    'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
                    'Accept': 'application/xml,text/xml;q=0.9,*/*;q=0.8',
                },
            });
            clearTimeout(t);
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const xml = await res.text();

            const blocks = [...xml.matchAll(/<event>([\s\S]*?)<\/event>/gi)].map((m) => m[1]);
            const parsed = [];
            for (const b of blocks) {
                const currency = parseTag(b, 'currency') || parseTag(b, 'country');
                const impact = parseImpact(parseTag(b, 'impact') || parseTag(b, 'impacttitle'));
                const date = parseTag(b, 'date');
                const time = parseTag(b, 'time');
                const title = parseTag(b, 'title');
                const ts = parseDateTime(date, time);
                if (!currency || !ts) continue;
                parsed.push({ currency: currency.toUpperCase(), impact, title, ts });
            }

            this.events = parsed;
            this.lastError = null;
            logger.info({ count: parsed.length, feed: this.feedUrl }, '🗞️ News gate refreshed');
        } catch (err) {
            this.lastError = err?.message || String(err);
            logger.warn({ err: this.lastError }, 'News gate refresh failed — fail-open');
        }
    }

    async check(symbol) {
        if (!this.enabled) return { allowed: true, reason: 'news_gate_disabled', sizeMultiplier: 1, newsRiskScore: 100 };

        await this.refreshIfNeeded();

        // Fail-open by design (avoid outage-induced no-trade deadlock)
        if (this.lastError) {
            return { allowed: true, reason: 'news_unavailable', sizeMultiplier: 1, newsRiskScore: 70 };
        }

        const now = Date.now();
        const ccy = symbolCurrencies(symbol);
        const relevant = this.events.filter((e) => ccy.some((c) => e.currency.includes(c)));

        let sizeMultiplier = 1;
        let newsRiskScore = 100;

        for (const e of relevant) {
            const minsTo = (e.ts - now) / 60000;

            // High-impact block window
            if (impactAtLeast(e.impact, this.minImpact) && minsTo <= this.blockBeforeMin && minsTo >= -this.blockAfterMin) {
                return {
                    allowed: false,
                    reason: `news_window_${e.currency}_${e.impact}`,
                    minutesToEvent: Number(minsTo.toFixed(1)),
                    event: e.title,
                    sizeMultiplier: 0,
                    newsRiskScore: 0,
                    impact: e.impact,
                };
            }

            // Medium-impact caution window -> reduce size, don't hard block
            if (e.impact === 'MEDIUM' && Math.abs(minsTo) <= this.mediumWindowMin) {
                sizeMultiplier = Math.min(sizeMultiplier, this.mediumSizeMultiplier);
                newsRiskScore = Math.min(newsRiskScore, 60);
            }
        }

        return {
            allowed: true,
            reason: sizeMultiplier < 1 ? 'medium_news_size_reduced' : 'no_high_impact_news',
            sizeMultiplier,
            newsRiskScore,
        };
    }
}
