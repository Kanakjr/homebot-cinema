'use strict';
// Express routes for the "foryou" plugin. Every endpoint runs behind ctx.auth.requireProfile
// so profiles stay isolated and kids profiles strictly receive kid-safe recommendations.

const { profileHistory } = require('../../../server/sdk');
const { buildRows, buildTasteProfile, scoreCandidate } = require('./engine');
const { buildCuratedRows, prepare, scoreTitle } = require('./curated');
const { LANES, CHOICES, DEFAULT_ANSWERS, HOT } = require('./base');
const fs = require('fs');
const path = require('path');

const ID_RE = /^tt\d{1,10}$/;
const CACHE_TTL_MS = 30 * 60 * 1000;
const PRIME_TTL_MS = 24 * 3600 * 1000;
const HISTORY_LIMIT = 500;
const ENGINE_VERSION = 7; // part of the cache key: bump when ranking changes

function registerRoutes({ app, requireProfile, db, tmdb, library, store, indexer, seedDir, plays = () => [], now = () => Date.now(), log = { warn: () => null }, imdbRatings = null }) {
    /**
     * The profile's base taste, or null. A file base-profile-<id>.json in the plugin's data folder is loaded once, for a
     * profile that has none (a way to set one up without answering in the app).
     */
    function baseFor(profile) {
        if (profile.is_kid) return null;
        const entry = store.getBase(profile.id);
        if (entry || !seedDir) return entry;
        const file = path.join(seedDir(), `base-profile-${Number(profile.id)}.json`);
        if (!fs.existsSync(file)) return null;
        try {
            store.setBase(profile.id, JSON.parse(fs.readFileSync(file, 'utf8')));
            fs.renameSync(file, `${file}.imported`);
        } catch (e) {
            log.warn(`could not import ${path.basename(file)}: ${e.message}`);
        }
        return store.getBase(profile.id);
    }

    const getServerSet = () => {
        try { return library ? library.imdbIdsOnServer() : new Set(); } catch (_) { return new Set(); }
    };
    const getServerItems = () => {
        try { return library ? (library.list({ limit: 100 }).items || []) : []; } catch (_) { return []; }
    };

    async function loadContext(profile) {
        const isKid = !!profile.is_kid;
        const history = profileHistory(db.raw, profile.id, HISTORY_LIMIT, { playedOnly: true, plays: plays(profile.id) });
        const { saved, blobStamp } = store.readSavedItems(profile.id);
        const feedbackMap = store.getFeedbackMap(profile.id);
        const liked = [...feedbackMap.values()].filter((f) => f.signal === 1).map((f) => ({ id: f.imdbId, type: f.type }));
        const serverItems = isKid ? [] : getServerItems();
        const genres = await indexer.ensurePool({ history, saved, liked, serverItems, isKid });
        const entry = baseFor(profile);
        // index what the profile names, in the background: the first run takes a while and the page asks again meanwhile
        if (entry && (now() - entry.primedAt > PRIME_TTL_MS || entry.primedAt && entry.base.lanes.hindi && entry.base.answers.hindi !== 'none' && (!entry.primed.hot || entry.primed.hotVersion !== HOT.version) || entry.primed.failed > 0 && now() - entry.primedAt > 10 * 60 * 1000)) {
            indexer.primeProfile(profile.id);
        }
        const onServerSet = getServerSet();

        // Collect all pool items + explicitly ensure every history/saved/liked/on-server title is in titlesById
        const pool = store.listPool({ limit: entry ? 6000 : 1200 });
        const titlesById = new Map(pool.map((t) => [t.id, t]));
        const neededIds = [
            ...history.map((h) => h.id),
            ...saved.map((s) => s.id),
            ...feedbackMap.keys(),
            ...onServerSet,
            ...(entry ? [...entry.base.anchors, ...entry.base.wants, ...entry.base.quit].map((t) => t.id) : []),
            ...(entry ? store.getTrending().ids : []),
            ...((entry && entry.primed.hot) || []).map((h) => h.id),
        ].filter((id) => !titlesById.has(id));
        if (neededIds.length) {
            for (const [id, t] of store.getTitles(neededIds).entries()) {
                titlesById.set(id, t);
                pool.push(t);
            }
        }
        // Also ensure neighbor titles of enriched seeds are present in pool
        const neighborIds = [];
        const anchorIds = entry ? [...entry.base.anchors, ...entry.base.wants].map((t) => t.id) : [];
        for (const id of [...history.slice(0, 60).map((h) => h.id), ...saved.slice(0, 40).map((x) => x.id), ...liked.map((l) => l.id), ...anchorIds]) {
            const t = titlesById.get(id);
            if (t && Array.isArray(t.recs)) {
                for (const cid of t.recs) {
                    if (!titlesById.has(cid)) neighborIds.push(cid);
                }
            }
        }
        if (neighborIds.length) {
            for (const [id, t] of store.getTitles(neighborIds).entries()) {
                titlesById.set(id, t);
                pool.push(t);
            }
        }

        const fbStamp = [...feedbackMap.values()].reduce((m, f) => Math.max(m, f.updatedAt || 0), 0);
        const seedSalt = store.getSeedSalt(profile.id);
        const stats = store.poolStats();
        const fingerprint = [
            blobStamp,
            history[0] ? history[0].lastWatched : 0,
            history.length,
            fbStamp,
            feedbackMap.size,
            onServerSet.size,
            stats.count,
            seedSalt,
            ENGINE_VERSION,
            entry ? `${entry.updatedAt}-${entry.primedAt}-${store.getTrending().fetchedAt}` : 'nobase',
        ].join(':');

        return { entry, isKid, history, saved, feedbackMap, genres, onServerSet, pool, titlesById, fingerprint, seedSalt };
    }

    // the cards show IMDb's score, like the title page; added on the way out, so cached rows pick it up as it arrives
    async function withImdb(payload) {
        if (!imdbRatings) return payload;
        const byId = new Map((await imdbRatings.apply(payload.rows.flatMap((r) => r.items))).map((i) => [i.id, i]));
        return { ...payload, rows: payload.rows.map((r) => ({ ...r, items: r.items.map((i) => byId.get(i.id) || i) })) };
    }
    async function rowsFor(profile, { scope = 'full', typeFilter = 'all', onlyOnServer = false, excludeIds = [] } = {}) {
        const ctx = await loadContext(profile);
        const cacheKey = `${profile.id}:${ctx.isKid ? 1 : 0}:${scope}:${typeFilter}:${onlyOnServer ? 1 : 0}:${excludeIds.join(',')}`;
        const cached = store.getCache(cacheKey, ctx.fingerprint, CACHE_TTL_MS);
        if (cached) return withImdb(cached);

        // a base profile with no lanes picked has nothing to anchor on: rank from behaviour as before
        const curated = !!ctx.entry && Object.keys(ctx.entry.base.lanes).length > 0;
        const built = (curated ? buildCuratedRows : buildRows)({
            ...(curated ? { base: ctx.entry.base, peopleTitles: ctx.entry.primed.peopleTitles || {}, tagged: ctx.entry.primed.tagged || {}, hot: ctx.entry.primed.hot || [], trendingIds: store.getTrending().ids } : {}),
            profileName: profile.name || 'You',
            isKid: ctx.isKid,
            history: ctx.history,
            saved: ctx.saved,
            feedbackMap: ctx.feedbackMap,
            pool: ctx.pool,
            titlesById: ctx.titlesById,
            onServerSet: ctx.onServerSet,
            genreByKey: ctx.genres.byKey,
            excludeIds,
            scope,
            typeFilter,
            onlyOnServer,
            seedSalt: ctx.seedSalt,
            now: now(),
        });

        const payload = {
            configured: true,
            profile: { id: profile.id, name: profile.name, isKid: ctx.isKid },
            ...built,
            hasBase: curated,
            // only while a new or edited profile has nothing indexed; the daily refresh is silent, so rows do not move mid-visit
            building: curated && !ctx.entry.primedAt && indexer.isPriming(profile.id),
            builtAt: new Date(now()).toISOString(),
        };
        if (!payload.building) store.setCache(cacheKey, ctx.fingerprint, payload, CACHE_TTL_MS);
        return withImdb(payload);
    }
    app.get('/api/foryou/rows', requireProfile, async (req, res) => {
        try {
            res.json(await rowsFor(req.profile, {
                scope: req.query.scope === 'board' ? 'board' : 'full',
                typeFilter: req.query.type === 'movie' || req.query.type === 'series' ? req.query.type : 'all',
                onlyOnServer: req.query.onServer === '1' || req.query.onServer === 'true',
                excludeIds: String(req.query.exclude || '').split(',').map((s) => s.trim()).filter((id) => ID_RE.test(id)).slice(0, 40),
            }));
        } catch (e) {
            log.warn(`rows failed for profile ${req.profile && req.profile.id}: ${e.message}`);
            res.status(e.status || 500).json({ error: e.message || 'foryou_failed' });
        }
    });

    app.post('/api/foryou/refresh', requireProfile, async (req, res) => {
        try {
            store.bumpSeedSalt(req.profile.id);
            res.json({ ok: true });
        } catch (e) {
            res.status(500).json({ error: e.message || 'refresh_failed' });
        }
    });

    app.get('/api/foryou/taste', requireProfile, async (req, res) => {
        try {
            const ctx = await loadContext(req.profile);
            const taste = buildTasteProfile({
                history: ctx.history,
                saved: ctx.saved,
                feedbackMap: ctx.feedbackMap,
                titlesById: ctx.titlesById,
                genreByKey: ctx.genres.byKey,
                now: now(),
            });
            res.json({
                profile: { id: req.profile.id, name: req.profile.name, isKid: ctx.isKid },
                hasSignals: taste.hasSignals,
                topGenres: taste.topGenres.map((g) => g.label),
                topThemes: taste.topThemes.map((k) => k.label),
                topDirectors: taste.topDirectors.map((d) => d.label),
                topLanguages: taste.topLanguages.map((l) => l.label),
                topDecades: taste.topDecades.map((d) => d.label),
                watchedCount: taste.watchedIds.size,
                likedCount: taste.likedIds.size,
                dismissedCount: taste.dismissedIds.size,
                poolCount: ctx.pool.length,
            });
        } catch (e) {
            res.status(500).json({ error: e.message || 'taste_failed' });
        }
    });

    app.get('/api/foryou/title/:type/:imdbId', requireProfile, async (req, res) => {
        const type = String(req.params.type || '');
        const imdbId = String(req.params.imdbId || '');
        if (type !== 'movie' && type !== 'series') return res.status(400).json({ error: 'invalid_type' });
        if (!ID_RE.test(imdbId)) return res.status(400).json({ error: 'invalid_imdb_id' });
        try {
            const feedbackMap = store.getFeedbackMap(req.profile.id);
            const fb = feedbackMap.get(imdbId);
            const isKid = !!req.profile.is_kid;
            let title = store.getTitle(imdbId);
            if (!title || !title.enriched) {
                try {
                    const prof = await tmdb.titleProfile(imdbId, type);
                    if (prof) {
                        store.upsertRichTitle(prof);
                        title = store.getTitle(imdbId);
                    }
                } catch (_) { /* keep going with whatever is cached */ }
            }
            const history = profileHistory(db.raw, req.profile.id, HISTORY_LIMIT, { playedOnly: true, plays: plays(req.profile.id) });
            const { saved } = store.readSavedItems(req.profile.id);
            const entry = baseFor(req.profile);
            const neededIds = [...new Set([...history.map((h) => h.id), ...saved.map((s) => s.id), ...feedbackMap.keys(), imdbId,
                ...(entry ? [...entry.base.anchors, ...entry.base.wants].map((t) => t.id) : [])])];
            const titlesById = store.getTitles(neededIds);
            const genres = await indexer.getGenreLookup();
            const taste = buildTasteProfile({ history, saved, feedbackMap, titlesById, genreByKey: genres.byKey, now: now() });
            // Score for explanation even if already watched, using a shallow copy without watched/dismissed exclusion
            let matchPct = null;
            let reasons = [];
            if (title && entry && Object.keys(entry.base.lanes).length) {
                const env = prepare({ base: entry.base, history, saved, feedbackMap, titlesById, genreByKey: genres.byKey,
                    peopleTitles: entry.primed.peopleTitles || {}, tagged: entry.primed.tagged || {}, onServerSet: getServerSet(), now: now() });
                const scored = scoreTitle(title, { ...env, excluded: new Set() }, { wanted: true });
                if (scored) {
                    matchPct = scored.matchPct;
                    reasons = scored.reasons;
                }
            } else if (title) {
                const probeTaste = { ...taste, watchedIds: new Set(), dismissedIds: new Set() };
                const scored = scoreCandidate(title, probeTaste, {
                    onServerSet: getServerSet(),
                    genreByKey: genres.byKey,
                    isKid,
                });
                if (scored) {
                    matchPct = scored.matchPct;
                    reasons = scored.reasons;
                }
            }
            res.json({
                imdbId,
                type,
                feedback: fb ? fb.signal : 0,
                matchPct,
                reasons,
                kidBlocked: !!(isKid && title && title.kidSafe === false),
            });
        } catch (e) {
            res.status(500).json({ error: e.message || 'title_lookup_failed' });
        }
    });

    const baseResponse = (profile, entry) => ({
        base: entry ? entry.base : null,
        building: indexer.isPriming(profile.id),
        lanes: LANES.map((l) => ({ id: l.id, label: l.label })),
        choices: CHOICES,
        defaults: DEFAULT_ANSWERS,
    });
    const adultsOnly = (req, res, next) => (req.profile.is_kid ? res.status(403).json({ error: 'adult_profiles_only' }) : next());

    app.get('/api/foryou/base', requireProfile, adultsOnly, (req, res) => {
        try {
            res.json(baseResponse(req.profile, baseFor(req.profile)));
        } catch (e) {
            res.status(500).json({ error: e.message || 'base_failed' });
        }
    });

    app.put('/api/foryou/base', requireProfile, adultsOnly, (req, res) => {
        try {
            const input = req.body && req.body.base;
            if (!input || typeof input !== 'object') return res.status(400).json({ error: 'invalid_base' });
            store.setBase(req.profile.id, input);
            indexer.primeProfile(req.profile.id);
            res.json(baseResponse(req.profile, store.getBase(req.profile.id)));
        } catch (e) {
            res.status(500).json({ error: e.message || 'base_save_failed' });
        }
    });

    app.delete('/api/foryou/base', requireProfile, adultsOnly, (req, res) => {
        try {
            store.deleteBase(req.profile.id);
            res.json(baseResponse(req.profile, null));
        } catch (e) {
            res.status(500).json({ error: e.message || 'base_delete_failed' });
        }
    });

    /** title picker for the taste questions */
    app.get('/api/foryou/search', requireProfile, async (req, res) => {
        try {
            const { items } = await tmdb.search(String(req.query.q || ''), { kids: !!req.profile.is_kid });
            res.json({ items: items.slice(0, 8).map((i) => ({ id: i.id, type: i.type, name: i.name, year: i.year, poster: i.poster })) });
        } catch (e) {
            res.status(e.status || 500).json({ error: e.message || 'search_failed' });
        }
    });

    app.get('/api/foryou/feedback', requireProfile, (req, res) => {
        try {
            res.json(store.listFeedback(req.profile.id));
        } catch (e) {
            res.status(500).json({ error: e.message || 'feedback_list_failed' });
        }
    });

    app.post('/api/foryou/feedback', requireProfile, async (req, res) => {
        try {
            const b = req.body || {};
            const imdbId = String(b.imdbId || '');
            const type = String(b.type || '');
            const signal = Number(b.signal);
            const saved = store.setFeedback(req.profile.id, { imdbId, type, signal });
            // Best-effort local feature indexing for newly liked/dismissed items so it shapes taste right away
            if (signal !== 0 && !store.getTitle(imdbId)) {
                try {
                    const prof = await tmdb.titleProfile(imdbId, type);
                    if (prof) store.upsertRichTitle(prof);
                } catch (_) { /* optional */ }
            }
            res.json({ ok: true, ...saved });
        } catch (e) {
            res.status(e.status || 500).json({ error: e.message || 'feedback_save_failed' });
        }
    });

    return { rowsFor };
}

module.exports = { registerRoutes };
