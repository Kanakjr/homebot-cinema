'use strict';
// Local metadata indexer for the "foryou" plugin.
// Pulls metadata and discovery candidates from ctx.services.tmdb + ctx.services.library and persists them into SQLite
// (`foryou_titles`). All recommendation scoring and filtering stays local on top of this SQLite index.

const { LANES, HOT } = require('./base');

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

    const priming = new Map();

    async function refreshTrending(genres) {
        if (now() - store.getTrending().fetchedAt < DAY) return;
        const { items } = await tmdb.trending();
        store.upsertBasicItems(items, genres.byKey);
        store.setTrending(items.map((i) => i.id));
    }

    /**
     * What is popular in Hindi on the subscriptions right now, series and movies taking turns, best first. With
     * `horror`, the horror that is streaming follows, marked: Hindi two for every one in another Indian language.
     */
    async function hotHindi(genres, horror) {
        const day = (ago) => new Date(now() - ago * DAY).toISOString().slice(0, 10);
        const shared = { lang: HOT.lang, region: HOT.region, sort: 'popularity', minVotes: HOT.minVotes, minRating: HOT.minRating, withoutGenreIds: HOT.withoutGenreIds };
        const queries = [
            { ...shared, type: 'series', airedFrom: day(HOT.seriesDays), airedTo: day(0) },
            { ...shared, type: 'movie', dateFrom: day(HOT.movieDays), dateTo: day(0) },
        ];
        const all = Object.keys(HOT.providers).map(Number);
        const fetch = async (q) => {
            const items = [];
            for (let page = 1; page <= HOT.pages; page++) {
                const res = await tmdb.discover({ ...q, page });
                items.push(...res.items);
                if (page >= (res.totalPages || 1)) break;
            }
            store.upsertBasicItems(items, genres.byKey);
            return items;
        };
        const [shows, films] = await Promise.all(queries.map((q) => fetch({ ...q, providers: all })));
        const soaps = new Set();
        const dropSoaps = (list) => runLimited(list, 4, async (s) => {
            const facts = await tmdb.details('tv', s.tmdbId, HOT.region);
            if (facts.episodes > HOT.maxEpisodes) soaps.add(s.id);
        });
        await dropSoaps(shows);
        const series = shows.map((i) => i.id).filter((id) => !soaps.has(id));
        const movies = films.map((i) => i.id);
        // which service each one is on: only for the label, so a failure here costs nothing else
        const on = new Map();
        await runLimited(Object.entries(HOT.providers).flatMap(([pid, name]) => queries.map((q) => ({ q, pid, name }))), 3, async ({ q, pid, name }) => {
            for (const { id } of await fetch({ ...q, providers: [Number(pid)] })) if (!on.has(id)) on.set(id, name);
        });
        const out = [];
        for (let i = 0; i < Math.max(series.length, movies.length); i++) {
            for (const id of [series[i], movies[i]]) if (id) out.push({ id, on: on.get(id) || null });
        }
        if (!horror) return out;

        const h = HOT.horror;
        const film = { type: 'movie', region: HOT.region, sort: 'popularity', genres: ['Horror'], providers: all, dateFrom: day(h.days), dateTo: day(0) };
        const hindiFilms = await fetch({ ...film, lang: HOT.lang, minVotes: HOT.minVotes, minRating: h.minRating });
        const hindiShows = await fetch({ ...shared, type: 'series', providers: all, keywords: h.seriesKeywords, minVotes: 1, minRating: h.minRating, airedFrom: day(h.days), airedTo: day(0) });
        await dropSoaps(hindiShows);
        const others = (await Promise.all(h.others.map((lang) => fetch({ ...film, lang, minVotes: h.othersMinVotes, minRating: h.othersMinRating }))))
            .flat().sort((a, b) => (b.popularity || 0) - (a.popularity || 0));
        const hindi = [...hindiShows.filter((i) => !soaps.has(i.id)), ...hindiFilms].sort((a, b) => (b.popularity || 0) - (a.popularity || 0));
        const scary = [];
        while (hindi.length || others.length) scary.push(...hindi.splice(0, 2), ...others.splice(0, 1));
        return [...out, ...scary.map(({ id }) => ({ id, on: on.get(id) || null, horror: true }))];
    }

    async function prime(base) {
        const genres = await getGenreLookup();
        let failed = 0;
        const attempt = async (fn) => {
            try { await fn(); } catch (e) { failed++; log.warn(`taste profile indexing: ${e.message}`); }
        };

        // 1. the favourites themselves: their "people also liked" lists are what the lanes are built around
        const titles = [...base.anchors, ...base.wants, ...base.quit];
        const have = store.getTitles(titles.map((t) => t.id));
        const stale = titles.filter((t) => { const row = have.get(t.id); return !row || !row.enriched || now() - row.updatedAt > ENRICH_TTL; });
        await runLimited(stale, 3, (t) => attempt(() => enrichSeed(t, genres)));

        // 2. candidates per lane
        const queries = LANES.filter((l) => base.lanes[l.id]).flatMap((l) => l.discover.map((q) => ({ ...q, lane: l.id })));
        const tagged = {};
        const partial = new Set(); // lanes with a failed query: what was found for them before stays
        await runLimited(queries, 3, ({ lane, tag, ...q }) => attempt(async () => {
            const known = new Set([...genres.byKey.entries()].filter(([k]) => k.startsWith(`${q.type}:`)).map(([, name]) => name));
            if ((q.genres || []).some((g) => !known.has(g))) return; // TMDB renamed or dropped a genre
            for (const page of [1, 2]) {
                const res = await tmdb.discover({ ...q, page }).catch((e) => { partial.add(lane); throw e; });
                if (!res || !Array.isArray(res.items)) continue;
                store.upsertBasicItems(res.items, genres.byKey);
                if (tag) tagged[lane] = [...(tagged[lane] || []), ...res.items.map((i) => i.id)];
            }
        }));

        // 3. films of the directors and actors named
        const peopleTitles = {};
        await runLimited(base.people, 2, (p) => attempt(async () => {
            const { items } = await tmdb.personMovies(p.name, p.role);
            store.upsertBasicItems(items, genres.byKey);
            peopleTitles[p.name] = items.map((i) => i.id);
        }));

        let hot = null; // null: not fetched, so an earlier list stays
        const horror = !!base.lanes.horror && !base.answers.never.includes('horror');
        if (base.lanes.hindi && base.answers.hindi !== 'none') await attempt(async () => { hot = await hotHindi(genres, horror); });

        await attempt(() => refreshTrending(genres));
        return { hot, hotVersion: HOT.version, peopleTitles, tagged, partial: [...partial], failed };
    }

    /** Index what a base profile needs. Safe to call often: one run per profile at a time, fresh data is not fetched again. */
    function primeProfile(profileId) {
        if (priming.has(profileId)) return priming.get(profileId);
        const entry = store.getBase(profileId);
        if (!entry) return Promise.resolve();
        const task = prime(entry.base)
            .then(({ partial, ...primed }) => {
                // a failed fetch never erases an earlier result
                const before = entry.primed.tagged || {};
                for (const lane of partial) primed.tagged[lane] = [...new Set([...(before[lane] || []), ...(primed.tagged[lane] || [])])];
                primed.peopleTitles = { ...entry.primed.peopleTitles, ...primed.peopleTitles };
                primed.hot = primed.hot || entry.primed.hot || [];
                store.setPrimed(profileId, entry.updatedAt, primed);
            })
            .catch((e) => log.warn(`taste profile indexing failed: ${e.message}`))
            .finally(() => priming.delete(profileId));
        priming.set(profileId, task);
        return task;
    }

    return { ensurePool, getGenreLookup, primeProfile, isPriming: (profileId) => priming.has(profileId) };
}

module.exports = { createIndexer, ENRICH_TTL, MIN_POOL_SIZE };
