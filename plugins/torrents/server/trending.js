'use strict';
// Builds and caches swarm-ranked Popular / Trending lists (movies, foreign, tv) from Prowlarr,
// enriched with TMDB posters/metadata and IMDb ratings.

const { normalizeResult, groupByTitle } = require('./grouping');

// Standard Torznab category IDs across Prowlarr indexers.
const CATEGORY_FEEDS = {
    movies: {
        label: 'Popular Movies',
        categories: [2000, 2040, 2045],
        type: 'movie',
    },
    foreign: {
        label: 'Foreign & Regional',
        categories: [2070, 2010, 2000],
        type: 'movie',
        foreignOnly: true,
    },
    tv: {
        label: 'Popular TV',
        categories: [5000, 5040, 5045],
        type: 'series',
    },
};

const MAX_ENRICH = 28;
const ENRICH_CONCURRENCY = 4;

async function enrichGroups(groups, { tmdb, imdbRatings, library, log }) {
    const onServer = library && typeof library.imdbIdsOnServer === 'function' ? library.imdbIdsOnServer() : new Set();
    const slice = groups.slice(0, MAX_ENRICH);
    const tmdbReady = tmdb && typeof tmdb.configured === 'function' && tmdb.configured();

    if (tmdbReady) {
        let cursor = 0;
        const worker = async () => {
            while (cursor < slice.length) {
                const idx = cursor++;
                const g = slice[idx];
                try {
                    let match = null;
                    if (g.imdbId && typeof tmdb.byImdb === 'function') {
                        match = await tmdb.byImdb(g.imdbId, g.type);
                    }
                    if (!match && typeof tmdb.search === 'function' && g.title && g.title.length >= 2) {
                        const found = await tmdb.search(g.title, { type: g.type, kids: false });
                        const items = (found && found.items) || [];
                        match = items.find((i) => g.year && i.year && Math.abs(Number(i.year) - Number(g.year)) <= 1) || items[0] || null;
                    }
                    if (match) {
                        g.imdbId = g.imdbId || match.id || null;
                        g.tmdbId = g.tmdbId || match.tmdbId || null;
                        g.displayTitle = match.name || g.title;
                        g.poster = match.poster || null;
                        g.background = match.background || null;
                        g.description = match.description || null;
                        g.rating = match.rating || null;
                        g.genres = Array.isArray(match.genres) ? match.genres : [];
                        g.year = g.year || match.year || null;
                        g.kidSafe = match.kidSafe;
                        g.metaType = match.type || g.type;
                    }
                } catch (e) {
                    if (log && log.warn) log.warn('TMDB enrich failed for', g.title, e.message);
                }
            }
        };
        await Promise.all(Array.from({ length: Math.min(ENRICH_CONCURRENCY, slice.length) }, worker));
    }

    // Apply IMDb ratings where available (same service used by Find / For You).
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

    return enriched;
}

function createTrendingService({ prowlarr, raw, settings, tmdb, imdbRatings, library, activity, log }) {
    let refreshing = false;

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
        const feed = CATEGORY_FEEDS[category];
        if (!feed) throw Object.assign(new Error('invalid_category'), { status: 400 });
        const cfg = settings.get();

        // Empty query returns the newest/popular feed from indexers supporting browse/search.
        const rawResults = await prowlarr.search({
            query: '',
            type: 'search',
            categories: feed.categories,
            limit: 200,
        });

        let normalized = rawResults.map(normalizeResult).filter(Boolean);
        // Filter by intended media type and avoid anime-episode noise in the general Movies chart.
        normalized = normalized.filter((r) => {
            const isAnimeCat = r.categories.some((c) => c === 5070 || c === 127720 || c === 140679);
            if (category === 'movies' && (isAnimeCat || r.parsed.episode !== null || r.parsed.season !== null)) return false;
            if (feed.foreignOnly && !r.parsed.isForeign) return false;
            if (!feed.foreignOnly && r.parsed.isForeign && category === 'movies') return true; // keep foreign movies in movies too when popular
            return r.parsed.type === feed.type || feed.foreignOnly;
        });

        const grouped = groupByTitle(normalized, { minSeeders: cfg.minSeeders, limit: 40 });
        const enriched = await enrichGroups(grouped, { tmdb, imdbRatings, library, log });
        const updatedAt = writeCache(category, enriched);
        return { category, updatedAt, count: enriched.length, items: enriched };
    }

    async function refreshAll({ force = false } = {}) {
        if (!prowlarr.configured()) return { skipped: 'not_configured' };
        if (refreshing) return { skipped: 'in_progress' };
        if (!force && activity && typeof activity.busy === 'function' && activity.busy()) {
            return { skipped: 'playback_active' };
        }
        refreshing = true;
        const summary = {};
        try {
            for (const cat of Object.keys(CATEGORY_FEEDS)) {
                try {
                    const r = await refreshCategory(cat);
                    summary[cat] = { ok: true, count: r.count, updatedAt: r.updatedAt };
                } catch (e) {
                    summary[cat] = { ok: false, error: e.message };
                    if (log && log.warn) log.warn(`trending refresh failed for ${cat}:`, e.message);
                }
            }
            return { ok: true, summary };
        } finally {
            refreshing = false;
        }
    }

    return { readCache, refreshCategory, refreshAll, isRefreshing: () => refreshing, categories: CATEGORY_FEEDS };
}

module.exports = { createTrendingService, CATEGORY_FEEDS, enrichGroups };
