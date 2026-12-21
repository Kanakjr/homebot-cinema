'use strict';
// Local metadata indexer for the "foryou" plugin.
// Pulls metadata and discovery candidates from ctx.services.tmdb + ctx.services.library and persists them into SQLite
// (`foryou_titles`). All recommendation scoring and filtering stays local on top of this SQLite index.

const DAY = 24 * 3600 * 1000;
const ENRICH_TTL = 14 * DAY;
const POOL_TTL = DAY;
const MIN_POOL_SIZE = 120;
const MAX_ENRICH_PER_CALL = 8;
const CONCURRENCY = 4;

async function runLimited(items, limit, fn) {
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (i < items.length) {
            const item = items[i++];
            try { await fn(item); } catch (_) { /* transient TMDB errors never fail recommendations */ }
        }
    }));
}

function createIndexer({ tmdb, library, store, now = () => Date.now(), log = { warn: () => null } }) {
    const inflight = new Map();
    let genreCache = { at: 0, byKey: new Map(), byName: new Map() };
    let lastPoolRefresh = 0;
    let lastKidsPoolRefresh = 0;

    async function getGenreLookup() {
        if (now() - genreCache.at < DAY && genreCache.byKey.size > 0) return genreCache;
        try {
            const opts = await tmdb.options();
            const byKey = new Map();
            const byName = new Map();
            for (const type of ['movie', 'series']) {
                for (const g of (opts.genres && opts.genres[type]) || []) {
                    if (!g || !g.id || !g.name) continue;
                    byKey.set(`${type}:${g.id}`, g.name);
                    byName.set(`${type}:${g.name.toLowerCase()}`, g.id);
                }
            }
            genreCache = { at: now(), byKey, byName };
        } catch (e) {
            log.warn(`genre lookup failed: ${e.message}`);
        }
        return genreCache;
    }

    async function enrichSeed(seed, genreLookup) {
        const prof = await tmdb.titleProfile(seed.id, seed.type);
        if (!prof) return;
        store.upsertRichTitle(prof);
        const neighbors = [...(prof.recommendations || []), ...(prof.similar || [])];
        if (neighbors.length) store.upsertBasicItems(neighbors, genreLookup.byKey);
    }

    async function ensurePool({ history = [], saved = [], liked = [], serverItems = [], isKid = false } = {}) {
        const key = isKid ? 'kid' : 'adult';
        if (inflight.has(key)) return inflight.get(key);

        const task = (async () => {
            const genres = await getGenreLookup();
            const stats = store.poolStats();
            const t = now();

            // 1. Seed TMDB discovery pool if local cache is empty, small, or stale
            const needPool = stats.count < MIN_POOL_SIZE || (t - lastPoolRefresh > POOL_TTL);
            if (needPool) {
                const queries = isKid
                    ? [
                        { type: 'movie', kids: true, sort: 'popularity', minVotes: 150, page: 1 },
                        { type: 'movie', kids: true, sort: 'rating', minVotes: 400, page: 1 },
                        { type: 'series', kids: true, sort: 'popularity', minVotes: 80, page: 1 },
                        { type: 'series', kids: true, sort: 'rating', minVotes: 150, page: 1 },
                    ]
                    : [
                        { type: 'movie', sort: 'popularity', minVotes: 150, page: 1 },
                        { type: 'movie', sort: 'popularity', minVotes: 150, page: 2 },
                        { type: 'movie', sort: 'rating', minVotes: 500, minRating: 7.4, page: 1 },
                        { type: 'series', sort: 'popularity', minVotes: 100, page: 1 },
                        { type: 'series', sort: 'popularity', minVotes: 100, page: 2 },
                        { type: 'series', sort: 'rating', minVotes: 250, minRating: 7.5, page: 1 },
                    ];
                await runLimited(queries, 3, async (q) => {
                    const res = await tmdb.discover(q);
                    if (res && Array.isArray(res.items)) store.upsertBasicItems(res.items, genres.byKey);
                });
                if (isKid) lastKidsPoolRefresh = t;
                else lastPoolRefresh = t;
            } else if (isKid && (t - lastKidsPoolRefresh > POOL_TTL)) {
                const kidQueries = [
                    { type: 'movie', kids: true, sort: 'popularity', minVotes: 100, page: 1 },
                    { type: 'series', kids: true, sort: 'popularity', minVotes: 60, page: 1 },
                ];
                await runLimited(kidQueries, 2, async (q) => {
                    const res = await tmdb.discover(q);
                    if (res && Array.isArray(res.items)) store.upsertBasicItems(res.items, genres.byKey);
                });
                lastKidsPoolRefresh = t;
            }

            // 2. Enrich top profile seeds (liked, recently watched, saved library, server library) that are missing or stale
            const candidates = [];
            const seen = new Set();
            const addCandidate = (it) => {
                if (!it || !it.id || seen.has(it.id)) return;
                seen.add(it.id);
                candidates.push({ id: it.id, type: it.type === 'series' ? 'series' : 'movie' });
            };
            for (const l of liked) addCandidate(l);
            for (const h of history.slice(0, 14)) addCandidate(h);
            for (const s of saved.slice(0, 8)) addCandidate(s);
            if (!isKid) {
                for (const sv of serverItems.slice(0, 8)) {
                    if (sv.imdbId) addCandidate({ id: sv.imdbId, type: sv.type });
                }
            }

            const existing = store.getTitles(candidates.map((c) => c.id));
            const toEnrich = candidates.filter((c) => {
                const row = existing.get(c.id);
                return !row || !row.enriched || (t - row.updatedAt > ENRICH_TTL);
            }).slice(0, MAX_ENRICH_PER_CALL);

            if (toEnrich.length > 0) {
                await runLimited(toEnrich, CONCURRENCY, (seed) => enrichSeed(seed, genres));
            }

            // 3. Ensure server library titles are at least minimally indexed (up to 6 uncached per request)
            if (library) {
                const uncachedServer = (serverItems || [])
                    .filter((s) => s && s.imdbId && !existing.has(s.imdbId))
                    .slice(0, 6);
                if (uncachedServer.length) {
                    const existingNow = store.getTitles(uncachedServer.map((s) => s.imdbId));
                    const missing = uncachedServer.filter((s) => !existingNow.has(s.imdbId));
                    await runLimited(missing, CONCURRENCY, (s) => enrichSeed({ id: s.imdbId, type: s.type }, genres));
                }
            }

            return genres;
        })();

        inflight.set(key, task);
        try {
            return await task;
        } finally {
            inflight.delete(key);
        }
    }

    return { ensurePool, getGenreLookup };
}

module.exports = { createIndexer, ENRICH_TTL, MIN_POOL_SIZE };
