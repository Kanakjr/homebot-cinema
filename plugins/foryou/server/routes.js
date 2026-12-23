'use strict';
// Express routes for the "foryou" plugin. Every endpoint runs behind ctx.auth.requireProfile
// so profiles stay isolated and kids profiles strictly receive kid-safe recommendations.

const { profileHistory } = require('../../../server/sdk');
const { buildRows, buildTasteProfile, scoreCandidate } = require('./engine');

const ID_RE = /^tt\d{1,10}$/;
const CACHE_TTL_MS = 30 * 60 * 1000;

function registerRoutes({ app, requireProfile, db, tmdb, library, store, indexer, plays = () => [], now = () => Date.now(), log = { warn: () => null } }) {
    const getServerSet = () => {
        try { return library ? library.imdbIdsOnServer() : new Set(); } catch (_) { return new Set(); }
    };
    const getServerItems = () => {
        try { return library ? (library.list({ limit: 100 }).items || []) : []; } catch (_) { return []; }
    };

    async function loadContext(profile) {
        const isKid = !!profile.is_kid;
        const history = profileHistory(db.raw, profile.id, 40, { playedOnly: true, plays: plays(profile.id) });
        const { saved, blobStamp } = store.readSavedItems(profile.id);
        const feedbackMap = store.getFeedbackMap(profile.id);
        const liked = [...feedbackMap.values()].filter((f) => f.signal === 1).map((f) => ({ id: f.imdbId, type: f.type }));
        const serverItems = isKid ? [] : getServerItems();
        const genres = await indexer.ensurePool({ history, saved, liked, serverItems, isKid });
        const onServerSet = getServerSet();

        // Collect all pool items + explicitly ensure every history/saved/liked/on-server title is in titlesById
        const pool = store.listPool({ limit: 1200 });
        const titlesById = new Map(pool.map((t) => [t.id, t]));
        const neededIds = [
            ...history.map((h) => h.id),
            ...saved.map((s) => s.id),
            ...feedbackMap.keys(),
            ...onServerSet,
        ].filter((id) => !titlesById.has(id));
        if (neededIds.length) {
            for (const [id, t] of store.getTitles(neededIds).entries()) {
                titlesById.set(id, t);
                pool.push(t);
            }
        }
        // Also ensure neighbor titles of enriched seeds are present in pool
        const neighborIds = [];
        for (const id of [...history.map((h) => h.id), ...saved.slice(0, 40).map((s) => s.id), ...liked.map((l) => l.id)]) {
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
        ].join(':');

        return { isKid, history, saved, feedbackMap, genres, onServerSet, pool, titlesById, fingerprint, seedSalt };
    }

    app.get('/api/foryou/rows', requireProfile, async (req, res) => {
        try {
            const scope = req.query.scope === 'board' ? 'board' : 'full';
            const typeFilter = req.query.type === 'movie' || req.query.type === 'series' ? req.query.type : 'all';
            const onlyOnServer = req.query.onServer === '1' || req.query.onServer === 'true';
            const excludeIds = String(req.query.exclude || '').split(',').map((s) => s.trim()).filter((id) => ID_RE.test(id)).slice(0, 40);

            const ctx = await loadContext(req.profile);
            const cacheKey = `${req.profile.id}:${ctx.isKid ? 1 : 0}:${scope}:${typeFilter}:${onlyOnServer ? 1 : 0}:${excludeIds.join(',')}`;
            const cached = store.getCache(cacheKey, ctx.fingerprint, CACHE_TTL_MS);
            if (cached) return res.json(cached);

            const built = buildRows({
                profileName: req.profile.name || 'You',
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
                profile: { id: req.profile.id, name: req.profile.name, isKid: ctx.isKid },
                ...built,
                builtAt: new Date(now()).toISOString(),
            };
            store.setCache(cacheKey, ctx.fingerprint, payload);
            res.json(payload);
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
            const history = profileHistory(db.raw, req.profile.id, 40, { playedOnly: true, plays: plays(req.profile.id) });
            const { saved } = store.readSavedItems(req.profile.id);
            const neededIds = [...new Set([...history.map((h) => h.id), ...saved.map((s) => s.id), ...feedbackMap.keys(), imdbId])];
            const titlesById = store.getTitles(neededIds);
            const genres = await indexer.getGenreLookup();
            const taste = buildTasteProfile({ history, saved, feedbackMap, titlesById, genreByKey: genres.byKey, now: now() });
            // Score for explanation even if already watched, using a shallow copy without watched/dismissed exclusion
            let matchPct = null;
            let reasons = [];
            if (title) {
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
}

module.exports = { registerRoutes };
