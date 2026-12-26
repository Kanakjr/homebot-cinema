'use strict';
// Builds and caches Popular / Trending lists:
//   - Prefers operator-configured weekly chart sources (charts.js).
//   - Falls back to Prowlarr feeds when no chart sources are configured.
// Enriches titles with smart multi-pass matching (TMDB -> Cinemeta -> Metahub),
// deduplicates post-enrichment (so two groups that resolve to the same show merge into one card),
// and pre-resolves top release magnets via fast direct Prowlarr indexers so Play/Download is instant.

const { normalizeResult, groupByTitle, dedupeReleases, swarmScore } = require('./grouping');
const { normKey } = require('./parser');

const FALLBACK_FEEDS = {
    movies: { label: 'Popular Movies', categories: [2000, 2040, 2045], type: 'movie' },
    foreign: { label: 'Foreign & Regional', categories: [2070, 2010, 2000], type: 'movie', foreignOnly: true },
    tv: { label: 'Popular TV', categories: [5000, 5040, 5045], type: 'series' },
};

const CINEMETA_BASE = 'https://v3-cinemeta.strem.io';
const METAHUB_POSTER = (imdbId) => `https://images.metahub.space/poster/medium/${encodeURIComponent(imdbId)}/img`;

const MAX_ENRICH = 80;
const ENRICH_CONCURRENCY = 6;
const PRE_RESOLVE_LIMIT = 25;
const TARGET_MIN_TITLES = 55;

function titleCandidates(rawTitle) {
    const t = String(rawTitle || '').trim();
    if (!t) return [];
    const cands = [t];
    const beforeSep = t.split(/\s*[:–—-]\s*/)[0].trim();
    if (beforeSep && beforeSep.length >= 3 && beforeSep !== t) cands.push(beforeSep);
    const stripped = t.replace(/\s*\([^)]*\)\s*/g, ' ').replace(/\s+\b(part|vol|chapter|season)\s*\w+$/i, '').trim();
    if (stripped && stripped.length >= 3 && !cands.includes(stripped)) cands.push(stripped);
    return cands;
}

function tokenOverlap(a, b) {
    const sa = new Set(normKey(a).split(' ').filter((w) => w.length > 1));
    const sb = new Set(normKey(b).split(' ').filter((w) => w.length > 1));
    if (!sa.size || !sb.size) return 0;
    let hit = 0;
    for (const w of sa) if (sb.has(w)) hit++;
    return hit / Math.max(sa.size, sb.size);
}

function pickBestCandidate(items, query, year) {
    if (!Array.isArray(items) || !items.length) return null;
    const nq = normKey(query);
    let best = null;
    let bestScore = -1;
    for (const it of items) {
        const name = it.name || it.title || '';
        const nn = normKey(name);
        const itYear = it.year || (it.releaseInfo ? parseInt(String(it.releaseInfo).slice(0, 4), 10) : null);
        let score = 0;
        if (nn === nq) score += 100;
        else if (nn.startsWith(nq) || nq.startsWith(nn)) score += 60;
        else score += Math.round(tokenOverlap(query, name) * 50);

        if (year && itYear && Number.isFinite(Number(itYear))) {
            const diff = Math.abs(Number(itYear) - Number(year));
            if (diff === 0) score += 35;
            else if (diff === 1) score += 20;
            else if (diff >= 3) score -= 35;
        }
        if (it.poster) score += 15;
        if (score > bestScore) {
            bestScore = score;
            best = it;
        }
    }
    return bestScore >= 40 ? best : null;
}

/** Merge groups that resolved to the same IMDb ID or normalized display title + type. */
function dedupeEnrichedGroups(groups) {
    const byKey = new Map();
    const out = [];
    for (const g of groups) {
        const k = g.imdbId
            ? `imdb:${g.imdbId}`
            : `${g.type}:${normKey(g.displayTitle || g.title)}`;
        if (!k || k.endsWith(':')) {
            out.push(g);
            continue;
        }
        const prev = byKey.get(k);
        if (!prev) {
            byKey.set(k, g);
            out.push(g);
            continue;
        }
        const mergedRels = dedupeReleases([...(prev.releases || []), ...(g.releases || [])])
            .sort((a, b) => swarmScore(b) - swarmScore(a));
        prev.releases = mergedRels.slice(0, 30);
        prev.releaseCount = mergedRels.length;
        prev.maxSeeders = Math.max(prev.maxSeeders || 0, g.maxSeeders || 0);
        prev.totalSeeders = mergedRels.reduce((n, r) => n + (r.seeders || 0), 0);
        prev.totalLeechers = mergedRels.reduce((n, r) => n + (r.leechers || 0), 0);
        prev.hasPack = Boolean(prev.hasPack || g.hasPack);
        prev.isForeign = Boolean(prev.isForeign || g.isForeign);
        prev.resolutions = [...new Set([...(prev.resolutions || []), ...(g.resolutions || [])])];
        prev.languages = [...new Set([...(prev.languages || []), ...(g.languages || [])])];
        prev.topRelease = prev.releases[0] || prev.topRelease;
        prev.swarmScore = Math.max(prev.swarmScore || 0, g.swarmScore || 0);
        if (!prev.poster && g.poster) prev.poster = g.poster;
        if (!prev.background && g.background) prev.background = g.background;
        if (!prev.description && g.description) prev.description = g.description;
        if (!prev.rating && g.rating) prev.rating = g.rating;
        if (!prev.imdbRating && g.imdbRating) prev.imdbRating = g.imdbRating;
        if (!prev.year && g.year) prev.year = g.year;
        if (!prev.genres || !prev.genres.length) prev.genres = g.genres || [];
        prev.onServer = Boolean(prev.onServer || g.onServer);
    }
    return out;
}

async function defaultCinemetaSearch(type, query, fetchImpl = fetch) {
    try {
        const kind = type === 'series' ? 'series' : 'movie';
        const url = `${CINEMETA_BASE}/catalog/${kind}/top/search=${encodeURIComponent(query)}.json`;
        const res = await fetchImpl(url, { signal: AbortSignal.timeout(7000) });
        if (!res.ok) return [];
        const data = await res.json();
        return Array.isArray(data && data.metas) ? data.metas.slice(0, 8) : [];
    } catch (_) {
        return [];
    }
}

async function defaultCinemetaMeta(type, imdbId, fetchImpl = fetch) {
    try {
        const kind = type === 'series' ? 'series' : 'movie';
        const res = await fetchImpl(`${CINEMETA_BASE}/meta/${kind}/${encodeURIComponent(imdbId)}.json`, { signal: AbortSignal.timeout(7000) });
        if (!res.ok) return null;
        const data = await res.json();
        return data && data.meta ? data.meta : null;
    } catch (_) {
        return null;
    }
}

async function enrichGroups(groups, { tmdb, imdbRatings, library, log, fetchImpl = fetch }) {
    const onServer = library && typeof library.imdbIdsOnServer === 'function' ? library.imdbIdsOnServer() : new Set();
    const slice = groups.slice(0, MAX_ENRICH);
    const tmdbReady = tmdb && typeof tmdb.configured === 'function' && tmdb.configured();

    let cursor = 0;
    const worker = async () => {
        while (cursor < slice.length) {
            const idx = cursor++;
            const g = slice[idx];
            try {
                let match = null;
                if (tmdbReady && g.imdbId && typeof tmdb.byImdb === 'function') {
                    match = await tmdb.byImdb(g.imdbId, g.type);
                }
                if (tmdbReady && (!match || !match.poster) && typeof tmdb.search === 'function') {
                    const cands = titleCandidates(g.title);
                    const altType = g.type === 'series' ? 'movie' : 'series';
                    for (const t of cands) {
                        const found = await tmdb.search(t, { type: g.type, kids: false }).catch(() => null);
                        const hit = pickBestCandidate(found && found.items, t, g.year);
                        if (hit && hit.poster) { match = hit; break; }
                        if (hit && !match) match = hit;
                    }
                    if (!match || !match.poster) {
                        const foundAlt = await tmdb.search(cands[0], { type: altType, kids: false }).catch(() => null);
                        const hitAlt = pickBestCandidate(foundAlt && foundAlt.items, cands[0], g.year);
                        if (hitAlt && hitAlt.poster && normKey(hitAlt.name) === normKey(cands[0])) {
                            match = hitAlt;
                        }
                    }
                }
                if ((!match || !match.poster) && g.imdbId) {
                    const cm = await defaultCinemetaMeta(g.type, g.imdbId, fetchImpl);
                    if (cm && cm.poster) {
                        match = {
                            id: cm.imdb_id || g.imdbId,
                            name: cm.name || g.title,
                            poster: cm.poster,
                            background: cm.background || null,
                            description: cm.description || null,
                            rating: cm.imdbRating ? Number(cm.imdbRating) : null,
                            genres: Array.isArray(cm.genres) ? cm.genres : [],
                            year: cm.releaseInfo ? parseInt(String(cm.releaseInfo).slice(0, 4), 10) : g.year,
                            type: cm.type || g.type,
                        };
                    }
                }
                if ((!match || !match.poster) && g.title && g.title.length >= 2) {
                    for (const t of titleCandidates(g.title).slice(0, 2)) {
                        const metas = await defaultCinemetaSearch(g.type, t, fetchImpl);
                        const cm = pickBestCandidate(metas, t, g.year);
                        if (cm && (cm.poster || cm.id)) {
                            match = {
                                id: cm.id || cm.imdb_id || g.imdbId,
                                name: cm.name || g.title,
                                poster: cm.poster || (cm.id && /^tt\d+$/.test(cm.id) ? METAHUB_POSTER(cm.id) : null),
                                background: cm.background || null,
                                description: cm.description || null,
                                rating: cm.imdbRating ? Number(cm.imdbRating) : null,
                                genres: Array.isArray(cm.genres) ? cm.genres : [],
                                year: cm.releaseInfo ? parseInt(String(cm.releaseInfo).slice(0, 4), 10) : g.year,
                                type: cm.type || g.type,
                            };
                            break;
                        }
                    }
                }

                if (match) {
                    g.imdbId = g.imdbId || match.id || null;
                    g.tmdbId = g.tmdbId || match.tmdbId || null;
                    g.displayTitle = match.name || g.title;
                    g.poster = match.poster || (g.imdbId && /^tt\d+$/.test(g.imdbId) ? METAHUB_POSTER(g.imdbId) : null);
                    g.background = match.background || null;
                    g.description = match.description || null;
                    g.rating = match.rating || null;
                    g.genres = Array.isArray(match.genres) ? match.genres : [];
                    g.year = g.year || match.year || null;
                    g.kidSafe = match.kidSafe;
                    g.metaType = match.type || g.type;
                } else if (g.imdbId && /^tt\d+$/.test(g.imdbId)) {
                    g.poster = METAHUB_POSTER(g.imdbId);
                }
            } catch (e) {
                if (log && log.warn) log.warn('enrich failed for', g.title, e.message);
            }
        }
    };
    await Promise.all(Array.from({ length: Math.min(ENRICH_CONCURRENCY, slice.length) }, worker));

    let enriched = slice.map((g) => ({
        ...g,
        id: g.imdbId || null,
        displayTitle: g.displayTitle || g.title,
        poster: g.poster || null,
        onServer: g.imdbId ? onServer.has(g.imdbId) : false,
    }));

    if (imdbRatings && typeof imdbRatings.apply === 'function') {
        try {
            enriched = await imdbRatings.apply(enriched);
        } catch (_) { /* keep existing ratings */ }
    }

    return dedupeEnrichedGroups(enriched);
}

/** Pre-resolve magnets for the top chart items via fast direct Prowlarr indexers (never blocks on solver). */
async function preResolveTopMagnets(groups, { prowlarr, charts }) {
    if (!prowlarr || !prowlarr.configured() || typeof prowlarr.fastIndexerIds !== 'function') return 0;
    const fastIds = await prowlarr.fastIndexerIds().catch(() => []);
    if (!fastIds.length) return 0;
    let resolvedCount = 0;
    const targets = groups.filter((g) => g.poster).slice(0, PRE_RESOLVE_LIMIT);
    const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

    for (const g of targets) {
        const rel = g.releases && g.releases[0];
        if (!rel || rel.magnetUrl || rel.infoHash || !rel.infoUrl) continue;
        const cached = charts && typeof charts.getCachedMagnet === 'function' ? charts.getCachedMagnet(rel.infoUrl) : null;
        if (cached) {
            const hm = cached.match(/btih:([a-f0-9]{40})/i);
            rel.magnetUrl = cached;
            if (hm) rel.infoHash = hm[1].toLowerCase();
            resolvedCount++;
            continue;
        }
        try {
            const targetNorm = norm(rel.title);
            const hits = await prowlarr.search({ query: rel.title.slice(0, 90), indexerIds: fastIds, limit: 10, timeout: 4500 });
            const match = hits.find((h) => norm(h.title) === targetNorm && (h.magnetUrl || h.infoHash))
                || hits.find((h) => norm(h.title).startsWith(targetNorm.slice(0, 26)) && (h.magnetUrl || h.infoHash));
            if (!match) continue;
            const mag = match.magnetUrl && match.magnetUrl.startsWith('magnet:')
                ? match.magnetUrl
                : (match.infoHash ? `magnet:?xt=urn:btih:${match.infoHash.toLowerCase()}&dn=${encodeURIComponent(rel.title)}` : null);
            if (!mag) continue;
            const hm = mag.match(/btih:([a-f0-9]{40})/i);
            rel.magnetUrl = mag;
            if (hm) rel.infoHash = hm[1].toLowerCase();
            if (charts && typeof charts.cacheMagnet === 'function') charts.cacheMagnet(rel.infoUrl, mag);
            resolvedCount++;
        } catch (_) { /* skip silently */ }
    }
    return resolvedCount;
}

function createTrendingService({ prowlarr, charts, raw, settings, tmdb, imdbRatings, library, activity, log }) {
    let refreshing = false;

    function getCategories() {
        if (charts && charts.configured()) {
            return charts.charts.map((c) => ({ id: c.id, label: c.label, type: c.type, source: 'chart' }));
        }
        return Object.entries(FALLBACK_FEEDS).map(([id, f]) => ({ id, label: f.label, type: f.type, source: 'prowlarr' }));
    }

    function hasCategory(id) {
        return getCategories().some((c) => c.id === id);
    }

    function readCache(category) {
        try {
            const row = raw.prepare('SELECT payload, updated_at FROM torrents_trending WHERE category = ?').get(category);
            if (!row) return { category, updatedAt: null, items: [] };
            const parsed = JSON.parse(row.payload);
            return {
                category,
                updatedAt: row.updated_at,
                items: Array.isArray(parsed) ? parsed : [],
            };
        } catch (_) {
            return { category, updatedAt: null, items: [] };
        }
    }

    function writeCache(category, items) {
        const now = new Date().toISOString();
        raw.prepare(
            'INSERT INTO torrents_trending (category, payload, updated_at) VALUES (?, ?, ?) '
            + 'ON CONFLICT(category) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at'
        ).run(category, JSON.stringify(items), now);
        return now;
    }

    async function refreshCategory(category) {
        if (!hasCategory(category)) throw Object.assign(new Error('invalid_category'), { status: 400 });
        const cfg = settings.get();
        const catMeta = getCategories().find((c) => c.id === category) || { type: 'movie' };
        const isSeries = catMeta.type === 'series';
        const isForeign = category.includes('foreign');
        let normalized = [];

        if (charts && charts.configured()) {
            normalized = await charts.fetchChart(category);
        } else {
            const feed = FALLBACK_FEEDS[category];
            const rawResults = await prowlarr.search({
                query: '',
                type: 'search',
                categories: feed.categories,
                limit: 200,
            });
            normalized = rawResults.map(normalizeResult).filter(Boolean).filter((r) => {
                const isAnimeCat = r.categories.some((c) => c === 5070 || c === 127720 || c === 140679);
                if (category === 'movies' && (isAnimeCat || r.parsed.episode !== null || r.parsed.season !== null)) return false;
                if (feed.foreignOnly && !r.parsed.isForeign) return false;
                if (r.seeders === 100 && r.leechers === 0) return false;
                return r.parsed.type === feed.type || feed.foreignOnly;
            });
        }

        // Supplement chart pools with high-seed Prowlarr releases when grouped titles would fall below TARGET_MIN_TITLES (55).
        let grouped = groupByTitle(normalized, { minSeeders: cfg.minSeeders, limit: 120 });
        if (grouped.length < TARGET_MIN_TITLES && prowlarr && prowlarr.configured()) {
            try {
                const cats = isSeries ? [5000, 5040, 5045] : (isForeign ? [2070, 2010, 2000] : [2000, 2040, 2045]);
                const extraRaw = await prowlarr.search({ query: '', type: 'search', categories: cats, limit: 200, timeout: 25000 });
                const extraNorm = extraRaw.map(normalizeResult).filter(Boolean).filter((r) => {
                    const isAnimeCat = r.categories.some((c) => c === 5070 || c === 127720 || c === 140679);
                    if (!isSeries && (isAnimeCat || r.parsed.episode !== null || r.parsed.season !== null)) return false;
                    if (isForeign && !r.parsed.isForeign) return false;
                    if (r.seeders === 100 && r.leechers === 0) return false;
                    return isForeign ? true : (r.parsed.type === (isSeries ? 'series' : 'movie'));
                });
                if (extraNorm.length > 0) {
                    normalized = normalized.concat(extraNorm);
                    grouped = groupByTitle(normalized, { minSeeders: cfg.minSeeders, limit: 120 });
                }
            } catch (_) { /* keep chart results */ }
        }

        if (!normalized.length) {
            const prev = readCache(category);
            if (prev.items.length) {
                return { category, updatedAt: prev.updatedAt, count: prev.items.length, items: prev.items, keptPrevious: true };
            }
            return { category, updatedAt: null, count: 0, items: [] };
        }

        const enriched = await enrichGroups(grouped, { tmdb, imdbRatings, library, log });
        enriched.sort((a, b) => (Number(!!b.poster) - Number(!!a.poster)) || (b.swarmScore - a.swarmScore));
        if (charts && charts.configured()) {
            await preResolveTopMagnets(enriched, { prowlarr, charts }).catch(() => 0);
        }
        const updatedAt = writeCache(category, enriched);
        return { category, updatedAt, count: enriched.length, items: enriched };
    }

    async function refreshAll({ force = false } = {}) {
        if (!prowlarr.configured() && !(charts && charts.configured())) return { skipped: 'not_configured' };
        if (refreshing) return { skipped: 'in_progress' };
        if (!force && activity && typeof activity.busy === 'function' && activity.busy()) {
            return { skipped: 'playback_active' };
        }
        refreshing = true;
        const summary = {};
        try {
            const cats = getCategories();
            for (let i = 0; i < cats.length; i++) {
                const cat = cats[i].id;
                try {
                    const r = await refreshCategory(cat);
                    summary[cat] = { ok: true, count: r.count, updatedAt: r.updatedAt, keptPrevious: !!r.keptPrevious };
                } catch (e) {
                    summary[cat] = { ok: false, error: e.message };
                    if (log && log.warn) log.warn(`trending refresh failed for ${cat}:`, e.message);
                }
                if (i < cats.length - 1) await new Promise((r) => setTimeout(r, 1500));
            }
            return { ok: true, summary };
        } finally {
            refreshing = false;
        }
    }

    return {
        readCache,
        refreshCategory,
        refreshAll,
        isRefreshing: () => refreshing,
        getCategories,
        hasCategory,
        categories: FALLBACK_FEEDS,
    };
}

module.exports = { createTrendingService, FALLBACK_FEEDS, enrichGroups, pickBestCandidate, titleCandidates, dedupeEnrichedGroups, preResolveTopMagnets };
