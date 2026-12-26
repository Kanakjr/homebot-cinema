'use strict';
// Generic, site-agnostic chart fetcher & HTML table parser with optional persistent SQLite magnet cache.
// Operators provide chart URLs via TORRENTS_CHARTS_JSON (gitignored data/plugins.json or .env)
// and an optional FlareSolverr/Byparr-compatible solver endpoint via TORRENTS_SOLVER_URL.
// Zero site names or URLs live in tracked code.

const { parseRelease } = require('./parser');

const DEFAULT_SOLVER_TIMEOUT_MS = 60000;
const MAGNET_TTL_MS = 14 * 24 * 60 * 60 * 1000;

function parseSizeBytes(raw) {
    const m = /([\d.,]+)\s*(TB|TiB|GB|GiB|MB|MiB|KB|KiB)\b/i.exec(String(raw || ''));
    if (!m) return 0;
    const n = parseFloat(m[1].replace(/,/g, ''));
    if (!Number.isFinite(n)) return 0;
    const u = m[2].toLowerCase();
    if (u.startsWith('t')) return Math.round(n * 1e12);
    if (u.startsWith('g')) return Math.round(n * 1e9);
    if (u.startsWith('m')) return Math.round(n * 1e6);
    if (u.startsWith('k')) return Math.round(n * 1e3);
    return Math.round(n);
}

function decodeEntities(str) {
    return String(str || '')
        .replace(/&amp;/g, '&')
        .replace(/&quot;/g, '"')
        .replace(/&#0?39;/g, '\'')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&nbsp;/g, ' ')
        .trim();
}

function parseChartHtml(html, { chartUrl, type = 'movie', foreignOnly = false, indexerLabel = 'Chart' } = {}) {
    let origin = '';
    try { origin = new URL(chartUrl).origin; } catch (_) { origin = ''; }
    const rows = [...String(html || '').matchAll(/<tr[\s\S]*?<\/tr>/gi)];
    const out = [];
    for (const r of rows) {
        const chunk = r[0];
        const links = [...chunk.matchAll(/<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)];
        let link = null;
        for (const l of links) {
            const href = l[1];
            const inner = decodeEntities(l[2].replace(/<[^>]+>/g, ''));
            if (!inner || inner.length < 3) continue;
            if (/\/sub\/|\/user\/|\/cat\//i.test(href)) continue;
            if (/\/torrent\//i.test(href) || /magnet:/i.test(href)) {
                link = { href, title: inner };
                break;
            }
        }
        if (!link) continue;

        const seedsMatch = /class="[^"]*\bseeds?\b[^"]*"[^>]*>\s*([\d,]+)\s*</i.exec(chunk);
        const leechMatch = /class="[^"]*\bleeches?\b[^"]*"[^>]*>\s*([\d,]+)\s*</i.exec(chunk);
        const sizeMatch = /class="[^"]*\bsize\b[^"]*"[^>]*>([^<]+)</i.exec(chunk);
        const dateMatch = /class="[^"]*\bcoll-date\b[^"]*"[^>]*>([^<]+)</i.exec(chunk);

        const seeders = seedsMatch ? parseInt(seedsMatch[1].replace(/,/g, ''), 10) : 0;
        const leechers = leechMatch ? parseInt(leechMatch[1].replace(/,/g, ''), 10) : 0;
        const size = sizeMatch ? parseSizeBytes(sizeMatch[1]) : 0;
        const isMagnet = link.href.startsWith('magnet:');
        const infoUrl = isMagnet ? null : (link.href.startsWith('http') ? link.href : (origin ? `${origin}${link.href.startsWith('/') ? '' : '/'}${link.href}` : null));
        const parsed = parseRelease(link.title, type === 'series' ? [5000] : [2000]);
        parsed.type = type;
        if (foreignOnly) parsed.isForeign = true;

        const infoHashMatch = isMagnet ? link.href.match(/btih:([a-f0-9]{40})/i) : null;
        const infoHash = infoHashMatch ? infoHashMatch[1].toLowerCase() : null;

        out.push({
            guid: infoUrl || infoHash || link.title,
            title: link.title.slice(0, 400),
            indexer: indexerLabel,
            size,
            sizeGB: size > 0 ? Math.round((size / 1e9) * 100) / 100 : null,
            seeders: Number.isFinite(seeders) ? seeders : 0,
            leechers: Number.isFinite(leechers) ? leechers : 0,
            grabs: 0,
            publishDate: dateMatch ? decodeEntities(dateMatch[1]) : null,
            infoUrl,
            magnetUrl: isMagnet ? link.href : null,
            downloadUrl: null,
            infoHash,
            imdbId: null,
            tmdbId: null,
            categories: type === 'series' ? [5000] : [2000],
            fromChart: true,
            parsed,
        });
    }
    return out;
}

function extractMagnetFromHtml(html) {
    const m = /href="(magnet:\?xt=urn:btih:[^"]+)"/i.exec(String(html || ''));
    return m ? decodeEntities(m[1]) : null;
}

function parseChartsConfig(rawJson) {
    if (!rawJson) return [];
    let parsed;
    try {
        parsed = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;
    } catch (_) {
        return [];
    }
    if (!Array.isArray(parsed)) return [];
    return parsed
        .filter((c) => c && typeof c.id === 'string' && /^[a-z0-9_-]{2,32}$/i.test(c.id) && (
            (typeof c.url === 'string' && /^https?:\/\//i.test(c.url))
            || (Array.isArray(c.urls) && c.urls.some((u) => typeof u === 'string' && /^https?:\/\//i.test(u)))
        ))
        .map((c) => {
            const urlList = Array.isArray(c.urls)
                ? c.urls.filter((u) => typeof u === 'string' && /^https?:\/\//i.test(u))
                : [];
            const primary = typeof c.url === 'string' && /^https?:\/\//i.test(c.url) ? c.url : urlList[0];
            const extraUrls = urlList.filter((u) => u !== primary);
            return {
                id: c.id.toLowerCase(),
                label: String(c.label || c.id).slice(0, 40),
                url: primary,
                extraUrls,
                fallbackUrl: typeof c.fallbackUrl === 'string' && /^https?:\/\//i.test(c.fallbackUrl) ? c.fallbackUrl : null,
                type: c.type === 'series' ? 'series' : 'movie',
                foreignOnly: Boolean(c.foreignOnly),
                indexerLabel: String(c.source || 'Chart').slice(0, 40),
            };
        });
}

function createChartsClient({ chartsJson, solverUrl = '', raw = null, fetchImpl = fetch, timeoutMs = DEFAULT_SOLVER_TIMEOUT_MS, now = () => Date.now() }) {
    const charts = parseChartsConfig(chartsJson);
    const solver = String(solverUrl || '').trim().replace(/\/+$/, '');
    const allowedOrigins = new Set();
    for (const c of charts) {
        for (const u of [c.url, ...(c.extraUrls || []), c.fallbackUrl]) {
            if (!u) continue;
            try { allowedOrigins.add(new URL(u).origin); } catch (_) { /* ignore invalid */ }
        }
    }
    const magnetCache = new Map();

    const configured = () => charts.length > 0;

    function getCachedMagnet(infoUrl) {
        if (!infoUrl) return null;
        const key = String(infoUrl);
        if (magnetCache.has(key)) return magnetCache.get(key);
        if (raw) {
            try {
                const row = raw.prepare('SELECT magnet_url, resolved_at FROM torrents_magnets WHERE info_url = ?').get(key);
                if (row && row.magnet_url && (now() - Number(row.resolved_at) < MAGNET_TTL_MS)) {
                    magnetCache.set(key, row.magnet_url);
                    return row.magnet_url;
                }
            } catch (_) { /* table not ready */ }
        }
        return null;
    }

    function cacheMagnet(infoUrl, magnet) {
        if (!infoUrl || !magnet || !String(magnet).startsWith('magnet:')) return;
        const key = String(infoUrl);
        const val = String(magnet);
        if (magnetCache.size > 1000) {
            const firstKey = magnetCache.keys().next().value;
            magnetCache.delete(firstKey);
        }
        magnetCache.set(key, val);
        if (raw) {
            try {
                const hm = val.match(/btih:([a-f0-9]{40})/i);
                const infoHash = hm ? hm[1].toLowerCase() : null;
                raw.prepare(
                    'INSERT INTO torrents_magnets (info_url, magnet_url, info_hash, resolved_at) VALUES (?, ?, ?, ?) '
                    + 'ON CONFLICT(info_url) DO UPDATE SET magnet_url = excluded.magnet_url, info_hash = excluded.info_hash, resolved_at = excluded.resolved_at'
                ).run(key, val, infoHash, now());
            } catch (_) { /* ignore persistence errors */ }
        }
    }

    async function fetchHtml(url, { timeout = timeoutMs } = {}) {
        if (solver) {
            const endpoint = solver.endsWith('/v1') ? solver : `${solver}/v1`;
            const res = await fetchImpl(endpoint, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ cmd: 'request.get', url, maxTimeout: Math.min(timeout, 60000) }),
                signal: AbortSignal.timeout(timeout + 15000),
            });
            if (!res.ok) throw new Error(`solver_http_${res.status}`);
            const data = await res.json();
            return (data && data.solution && data.solution.response) || '';
        }
        const res = await fetchImpl(url, {
            method: 'GET',
            headers: { 'User-Agent': 'Mozilla/5.0' },
            signal: AbortSignal.timeout(20000),
        });
        if (!res.ok) throw new Error(`chart_http_${res.status}`);
        return res.text();
    }

    async function tryFetchUrl(url, cfg, attempts = 3) {
        const timeouts = [45000, 60000, 60000];
        for (let attempt = 0; attempt < attempts; attempt++) {
            const html = await fetchHtml(url, { timeout: timeouts[attempt] || 60000 });
            const items = parseChartHtml(html, {
                chartUrl: url,
                type: cfg.type,
                foreignOnly: cfg.foreignOnly,
                indexerLabel: cfg.indexerLabel,
            });
            if (items.length > 0) return items;
            if (attempt < attempts - 1) {
                await new Promise((r) => setTimeout(r, 2500 * (attempt + 1)));
            }
        }
        return [];
    }

    async function fetchChart(chartId) {
        const cfg = charts.find((c) => c.id === chartId);
        if (!cfg) throw Object.assign(new Error('invalid_category'), { status: 400 });
        let combined = await tryFetchUrl(cfg.url, cfg, 3);
        if (combined.length === 0 && cfg.fallbackUrl) {
            combined = await tryFetchUrl(cfg.fallbackUrl, cfg, 2);
        }
        // Optional extra chart URLs (e.g. top-100 / daily trending) merged to reach 50+ unique titles.
        if (Array.isArray(cfg.extraUrls) && cfg.extraUrls.length > 0) {
            for (const extra of cfg.extraUrls) {
                try {
                    const more = await tryFetchUrl(extra, cfg, 2);
                    if (more.length > 0) combined = combined.concat(more);
                } catch (_) { /* keep primary results */ }
            }
        }
        return combined;
    }

    /** Only resolves detail URLs whose origin matches an operator-configured chart (SSRF guard). */
    async function resolveMagnetFromInfoUrl(infoUrl) {
        if (!infoUrl || typeof infoUrl !== 'string') return null;
        const cached = getCachedMagnet(infoUrl);
        if (cached) return cached;
        let parsed;
        try { parsed = new URL(infoUrl); } catch (_) { return null; }
        if (!allowedOrigins.has(parsed.origin)) return null;
        const html = await fetchHtml(parsed.toString(), { timeout: 55000 });
        const mag = extractMagnetFromHtml(html);
        if (mag) cacheMagnet(infoUrl, mag);
        return mag;
    }

    return {
        configured,
        charts,
        fetchChart,
        resolveMagnetFromInfoUrl,
        getCachedMagnet,
        cacheMagnet,
        allowedOrigins,
    };
}

module.exports = { createChartsClient, parseChartHtml, parseChartsConfig, parseSizeBytes, extractMagnetFromHtml };
