'use strict';
// Express routes for plugins/torrents under /api/torrents/*.
// All routes sit behind the core login gate; search/browse/grab also enforce active profile + non-kid guard.

const { normalizeResult, dedupeReleases, sortReleases } = require('./grouping');

const CATEGORY_MAP = {
    all: [],
    movies: [2000, 2040, 2045],
    tv: [5000, 5040, 5045],
    foreign: [2070, 2010],
};

function sanitizeReleaseOut(r) {
    return {
        guid: r.guid,
        title: r.title,
        indexer: r.indexer,
        size: r.size,
        sizeGB: r.sizeGB,
        seeders: r.seeders,
        leechers: r.leechers,
        grabs: r.grabs,
        publishDate: r.publishDate,
        infoUrl: r.infoUrl,
        magnetUrl: r.magnetUrl,
        downloadUrl: r.downloadUrl,
        infoHash: r.infoHash,
        imdbId: r.imdbId,
        tmdbId: r.tmdbId,
        categories: r.categories,
        parsed: {
            title: r.parsed.title,
            year: r.parsed.year,
            type: r.parsed.type,
            kind: r.parsed.kind,
            season: r.parsed.season,
            seasonEnd: r.parsed.seasonEnd,
            episode: r.parsed.episode,
            episodeEnd: r.parsed.episodeEnd,
            isPack: r.parsed.isPack,
            isComplete: r.parsed.isComplete,
            packLabel: r.parsed.packLabel,
            resolution: r.parsed.resolution,
            source: r.parsed.source,
            codec: r.parsed.codec,
            hdr: r.parsed.hdr,
            audio: r.parsed.audio,
            languages: r.parsed.languages,
            isDualAudio: r.parsed.isDualAudio,
            isForeign: r.parsed.isForeign,
            isCam: r.parsed.isCam,
        },
    };
}

function parseMagnetDetails(magnetUrl, fallbackHash = null) {
    let infoHash = fallbackHash && /^[a-f0-9]{40}$/i.test(fallbackHash) ? fallbackHash.toLowerCase() : null;
    const sources = [];
    if (typeof magnetUrl === 'string' && magnetUrl.startsWith('magnet:')) {
        const hm = magnetUrl.match(/btih:([a-f0-9]{40})/i);
        if (hm) infoHash = hm[1].toLowerCase();
        const seen = new Set();
        const qIdx = magnetUrl.indexOf('?');
        if (qIdx !== -1) {
            const sp = new URLSearchParams(magnetUrl.slice(qIdx + 1));
            for (const tr of sp.getAll('tr')) {
                const clean = tr.trim();
                if (!clean || seen.has(clean)) continue;
                seen.add(clean);
                sources.push(`tracker:${clean}`);
                if (sources.length >= 20) break;
            }
        }
    }
    if (infoHash && !sources.includes(`dht:${infoHash}`)) {
        sources.push(`dht:${infoHash}`);
    }
    return { infoHash, sources };
}

function registerTorrentsRoutes(app, { prowlarr, charts, trending, settings, auth, downloadsManager, db, log }) {
    const notKids = (req, res, next) => (req.profile && (req.profile.is_kid || req.profile.isKid) ? res.status(403).json({ error: 'kids_restricted' }) : next());
    const guard = auth.requireProfile ? [auth.requireProfile, notKids] : [notKids];
    const adminGuard = [auth.requireAdmin];

    const fail = (res, e) => {
        const status = e.status || 500;
        if (status >= 500 && log && log.error) log.error('[torrents]', e.message);
        res.status(status).json({ error: e.message || 'error' });
    };

    app.get('/api/torrents/status', async (req, res) => {
        res.set('Cache-Control', 'private, no-store');
        try {
            const st = await prowlarr.status();
            const isAdmin = req.login && auth.adminFor ? auth.adminFor(req.login.email, req.profile && req.profile.id) : false;
            const cfg = settings.get();
            res.json({
                configured: st.configured,
                reachable: st.reachable,
                error: st.error || null,
                version: isAdmin ? st.version : undefined,
                indexerCount: st.indexerCount || 0,
                enabledCount: st.enabledCount || 0,
                indexers: isAdmin ? st.indexers : undefined,
                health: isAdmin ? st.health : undefined,
                refreshing: trending.isRefreshing(),
                folders: {
                    stagingDir: cfg.stagingDir,
                    moviesDir: cfg.moviesDir,
                    tvDir: cfg.tvDir,
                },
            });
        } catch (e) { fail(res, e); }
    });

    app.get('/api/torrents/settings', ...adminGuard, (_req, res) => {
        res.set('Cache-Control', 'private, no-store');
        res.json({ settings: settings.get(), defaults: settings.defaults });
    });

    app.put('/api/torrents/settings', ...adminGuard, (req, res) => {
        try {
            const updated = settings.update(req.body || {});
            db.audit(req.login.email, null, 'torrents.settings', updated);
            res.json({ settings: updated });
        } catch (e) { fail(res, e); }
    });

    const CATEGORY_ALIASES = {
        movies: 'movies_popular',
        foreign: 'movies_foreign',
        tv: 'tv_popular',
    };

    app.get('/api/torrents/trending', ...guard, async (req, res) => {
        res.set('Cache-Control', 'private, no-store');
        try {
            const cats = trending.getCategories();
            const rawCat = String(req.query.category || (cats[0] && cats[0].id) || 'movies').toLowerCase();
            const requested = trending.hasCategory(rawCat)
                ? rawCat
                : (CATEGORY_ALIASES[rawCat] && trending.hasCategory(CATEGORY_ALIASES[rawCat]) ? CATEGORY_ALIASES[rawCat] : rawCat);
            if (!trending.hasCategory(requested)) return res.status(400).json({ error: 'invalid_category' });
            const active = cats.find((c) => c.id === requested);
            const cached = trending.readCache(requested);
            res.json({
                category: requested,
                label: active ? active.label : requested,
                categories: cats,
                updatedAt: cached.updatedAt,
                refreshing: trending.isRefreshing(),
                configured: prowlarr.configured() || (charts && charts.configured()),
                items: cached.items,
            });
        } catch (e) { fail(res, e); }
    });

    app.post('/api/torrents/trending/refresh', ...adminGuard, async (req, res) => {
        try {
            const category = req.body && req.body.category ? String(req.body.category).toLowerCase() : null;
            if (category) {
                const result = await trending.refreshCategory(category);
                db.audit(req.login.email, null, 'torrents.trending_refresh', { category, count: result.count });
                return res.json({ ok: true, category, count: result.count, updatedAt: result.updatedAt });
            }
            const result = await trending.refreshAll({ force: true });
            db.audit(req.login.email, null, 'torrents.trending_refresh', { all: true });
            res.json(result);
        } catch (e) { fail(res, e); }
    });

    app.get('/api/torrents/search', ...guard, async (req, res) => {
        res.set('Cache-Control', 'private, no-store');
        try {
            const q = String(req.query.q || '').trim().slice(0, 120);
            const category = String(req.query.category || 'all').toLowerCase();
            const kind = String(req.query.kind || 'all').toLowerCase();
            const resolution = String(req.query.resolution || '').trim();
            const sort = String(req.query.sort || 'seeders').toLowerCase();
            const limit = Math.min(Math.max(Number(req.query.limit) || 100, 10), 200);
            const minSeeders = req.query.minSeeders !== undefined ? Math.max(0, Number(req.query.minSeeders) || 0) : 0;

            if (!(category in CATEGORY_MAP)) return res.status(400).json({ error: 'invalid_category' });

            const rawResults = await prowlarr.search({
                query: q,
                type: 'search',
                categories: CATEGORY_MAP[category],
                limit: 200,
            });
            let items = dedupeReleases(rawResults.map(normalizeResult).filter(Boolean));
            if (minSeeders > 0) items = items.filter((r) => r.seeders >= minSeeders);
            if (kind === 'movie' || kind === 'episode' || kind === 'pack') {
                items = items.filter((r) => r.parsed.kind === kind);
            }
            if (category === 'foreign') {
                items = items.filter((r) => r.parsed.isForeign);
            }
            if (resolution) {
                items = items.filter((r) => r.parsed.resolution === resolution);
            }
            items = sortReleases(items, sort).slice(0, limit);

            res.json({
                query: q,
                category,
                kind,
                sort,
                total: items.length,
                items: items.map(sanitizeReleaseOut),
            });
        } catch (e) { fail(res, e); }
    });

    app.get('/api/torrents/title', ...guard, async (req, res) => {
        res.set('Cache-Control', 'private, no-store');
        try {
            const type = req.query.type === 'series' ? 'series' : 'movie';
            const title = String(req.query.title || '').trim().slice(0, 120);
            const year = req.query.year ? String(req.query.year).slice(0, 4) : '';
            const imdbId = req.query.imdbId && /^tt\d+$/i.test(String(req.query.imdbId)) ? String(req.query.imdbId).toLowerCase() : null;
            const season = req.query.season ? Number(req.query.season) : null;

            if (!title && !imdbId) return res.status(400).json({ error: 'title_or_imdbId_required' });

            const queryParts = [];
            if (title) queryParts.push(title);
            if (type === 'movie' && year && /^\d{4}$/.test(year)) queryParts.push(year);
            const q = queryParts.join(' ');
            const categories = type === 'series' ? [5000, 5040, 5045] : [2000, 2040, 2045, 2070];

            const rawResults = await prowlarr.search({
                query: q,
                type: 'search',
                categories,
                limit: 150,
            });
            let items = dedupeReleases(rawResults.map(normalizeResult).filter(Boolean));
            if (season !== null && Number.isInteger(season) && season > 0) {
                const matchSeason = items.filter((r) => (
                    r.parsed.season === season
                    || (r.parsed.season !== null && r.parsed.seasonEnd !== null && season >= r.parsed.season && season <= r.parsed.seasonEnd)
                    || (r.parsed.isComplete && !r.parsed.season)
                ));
                if (matchSeason.length) items = matchSeason;
            }
            const packs = sortReleases(items.filter((r) => r.parsed.isPack), 'seeders').slice(0, 25);
            const singles = sortReleases(items.filter((r) => !r.parsed.isPack), 'seeders').slice(0, 40);

            res.json({
                query: q,
                type,
                imdbId,
                packs: packs.map(sanitizeReleaseOut),
                releases: singles.map(sanitizeReleaseOut),
            });
        } catch (e) { fail(res, e); }
    });

    const resolveReleaseMagnet = async ({ title, magnetUrl, infoHash, downloadUrl, infoUrl }) => {
        if (typeof magnetUrl === 'string' && magnetUrl.startsWith('magnet:')) return magnetUrl;
        if (typeof infoHash === 'string' && /^[a-f0-9]{40}$/i.test(infoHash)) {
            return `magnet:?xt=urn:btih:${infoHash.toLowerCase()}&dn=${encodeURIComponent(title)}`;
        }
        if (typeof downloadUrl === 'string' && downloadUrl.length > 0) {
            return prowlarr.resolveMagnet(downloadUrl);
        }
        if (typeof infoUrl === 'string' && infoUrl.length > 0 && charts && charts.configured()) {
            const cached = typeof charts.getCachedMagnet === 'function' ? charts.getCachedMagnet(infoUrl) : null;
            if (cached) return cached;
            // Fast path: check direct (non-solver) Prowlarr indexers first so Play/Download resolves in ~1 s instead of waiting on a headless browser.
            if (prowlarr.configured() && typeof prowlarr.fastIndexerIds === 'function' && title) {
                try {
                    const fastIds = await prowlarr.fastIndexerIds();
                    if (fastIds.length) {
                        const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
                        const targetNorm = norm(title);
                        const hits = await prowlarr.search({ query: title.slice(0, 100), indexerIds: fastIds, limit: 15, timeout: 6000 });
                        const exact = hits.find((h) => norm(h.title) === targetNorm && (h.magnetUrl || h.infoHash))
                            || hits.find((h) => norm(h.title).startsWith(targetNorm.slice(0, 28)) && (h.magnetUrl || h.infoHash));
                        if (exact) {
                            const mag = exact.magnetUrl && exact.magnetUrl.startsWith('magnet:')
                                ? exact.magnetUrl
                                : (exact.infoHash ? `magnet:?xt=urn:btih:${exact.infoHash.toLowerCase()}&dn=${encodeURIComponent(title)}` : null);
                            if (mag) {
                                if (typeof charts.cacheMagnet === 'function') charts.cacheMagnet(infoUrl, mag);
                                return mag;
                            }
                        }
                    }
                } catch (_) { /* fall through to solver */ }
            }
            return charts.resolveMagnetFromInfoUrl(infoUrl);
        }
        return null;
    };

    app.post('/api/torrents/resolve', ...guard, async (req, res) => {
        res.set('Cache-Control', 'private, no-store');
        try {
            const b = req.body || {};
            const title = String(b.title || 'Media').slice(0, 200);
            const magnet = await resolveReleaseMagnet({
                title,
                magnetUrl: b.magnetUrl,
                infoHash: b.infoHash,
                downloadUrl: b.downloadUrl,
                infoUrl: b.infoUrl,
            });
            const parsed = parseMagnetDetails(magnet, b.infoHash);
            if (!parsed.infoHash) {
                return res.status(422).json({ error: 'no_infohash', message: 'Could not resolve a playable torrent hash for this release.' });
            }
            res.json({
                magnetUrl: magnet || `magnet:?xt=urn:btih:${parsed.infoHash}&dn=${encodeURIComponent(title)}`,
                infoHash: parsed.infoHash,
                sources: parsed.sources,
            });
        } catch (e) { fail(res, e); }
    });

    app.post('/api/torrents/grab', ...guard, async (req, res) => {
        try {
            const b = req.body || {};
            const meta = b.meta || {};
            const type = meta.type === 'series' ? 'series' : 'movie';
            const title = String(meta.title || meta.showTitle || b.title || 'Media').slice(0, 200);
            const showTitle = meta.showTitle ? String(meta.showTitle).slice(0, 200) : (type === 'series' ? title : null);
            const imdbId = meta.imdbId && /^tt\d+$/i.test(String(meta.imdbId)) ? String(meta.imdbId).toLowerCase() : null;
            const tmdbId = meta.tmdbId && Number.isFinite(Number(meta.tmdbId)) ? Number(meta.tmdbId) : null;
            const season = meta.season !== undefined && meta.season !== null ? Number(meta.season) : null;
            const episode = meta.episode !== undefined && meta.episode !== null ? Number(meta.episode) : null;
            const isPack = Boolean(b.isPack || (type === 'series' && season !== null && episode === null));

            const magnet = await resolveReleaseMagnet({
                title: String(b.title || title),
                magnetUrl: b.magnetUrl,
                infoHash: b.infoHash,
                downloadUrl: b.downloadUrl,
                infoUrl: b.infoUrl,
            });
            if (!magnet) return res.status(422).json({ error: 'no_magnet', message: 'Release has no magnet link or torrent URL.' });

            const cfg = settings.get();
            const record = await downloadsManager.addDownload({
                magnet,
                mediaId: imdbId ? (type === 'series' && season !== null && episode !== null ? `${imdbId}:${season}:${episode}` : imdbId) : undefined,
                imdbId,
                tmdbId,
                title,
                showTitle,
                type,
                season: Number.isFinite(season) ? season : null,
                episode: Number.isFinite(episode) ? episode : null,
                poster: typeof meta.poster === 'string' ? meta.poster : null,
                year: meta.year ? Number(meta.year) || null : null,
                downloadDir: cfg.stagingDir,
                isPack,
                sourceIndexer: b.indexer ? String(b.indexer).slice(0, 80) : null,
            });

            db.audit(req.login.email, req.profile && req.profile.id, 'torrents.grab', {
                title,
                indexer: b.indexer || null,
                isPack,
                stagingDir: cfg.stagingDir,
            });

            res.json({ success: true, record, stagingDir: cfg.stagingDir });
        } catch (e) { fail(res, e); }
    });
}

module.exports = { registerTorrentsRoutes };
