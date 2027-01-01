'use strict';
// Express routes for plugins/torrents under /api/torrents/*.
// All routes sit behind the core login gate; search/browse/grab/resolve/probe/pack-files also enforce profile + non-kid guard.

const { normalizeResult, dedupeReleases, sortReleases } = require('./grouping');
const { pickBestQuality, evaluateQuality, parseStreamInfo, DEFAULT_TRACKERS } = require('../../../server/sdk');

const FALLBACK_TRACKERS = Array.isArray(DEFAULT_TRACKERS) ? DEFAULT_TRACKERS : [];
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32ToHex(b32) {
    const clean = String(b32 || '').toUpperCase().replace(/=+$/, '');
    if (!/^[A-Z2-7]{32}$/.test(clean)) return null;
    let bits = '';
    for (const ch of clean) {
        const idx = BASE32_ALPHABET.indexOf(ch);
        if (idx === -1) return null;
        bits += idx.toString(2).padStart(5, '0');
    }
    let hex = '';
    for (let i = 0; i + 4 <= bits.length && hex.length < 40; i += 4) {
        hex += parseInt(bits.slice(i, i + 4), 2).toString(16);
    }
    return hex.length === 40 ? hex : null;
}

function normalizeBtih(rawHash) {
    const h = String(rawHash || '').trim();
    if (/^[a-f0-9]{40}$/i.test(h)) return h.toLowerCase();
    if (/^[a-z2-7]{32}$/i.test(h)) return base32ToHex(h);
    return null;
}

const CATEGORY_MAP = {
    all: [],
    movies: [2000, 2040, 2045],
    tv: [5000, 5040, 5045],
    foreign: [2070, 2010],
};

const CATEGORY_ALIASES = {
    movies: 'movies_popular',
    foreign: 'movies_foreign',
    tv: 'tv_popular',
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
        serverStatus: r.serverStatus || null,
        qualityMatch: r.qualityMatch || null,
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

function parseMagnetDetails(magnetUrl, fallbackHash = null, defaultTrackers = FALLBACK_TRACKERS) {
    let infoHash = normalizeBtih(fallbackHash);
    const sources = [];
    const seen = new Set();
    const addTracker = (raw) => {
        const clean = String(raw || '').trim();
        if (!clean || seen.has(clean) || sources.length >= 20) return;
        seen.add(clean);
        sources.push(`tracker:${clean}`);
    };
    if (typeof magnetUrl === 'string' && magnetUrl.startsWith('magnet:')) {
        const hm = magnetUrl.match(/btih:([a-z0-9]{32,40})/i);
        if (hm) {
            const parsedHash = normalizeBtih(hm[1]);
            if (parsedHash) infoHash = parsedHash;
        }
        const qIdx = magnetUrl.indexOf('?');
        if (qIdx !== -1) {
            const sp = new URLSearchParams(magnetUrl.slice(qIdx + 1));
            for (const tr of sp.getAll('tr')) addTracker(tr);
        }
    }
    for (const tr of Array.isArray(defaultTrackers) ? defaultTrackers : []) addTracker(tr);
    if (infoHash && !sources.includes(`dht:${infoHash}`)) {
        sources.push(`dht:${infoHash}`);
    }
    return { infoHash, sources };
}

function withTrackersMagnet(magnetUrl, infoHash, title, sources) {
    const trackers = (sources || []).filter((s) => typeof s === 'string' && s.startsWith('tracker:')).map((s) => s.slice(8));
    if (typeof magnetUrl === 'string' && magnetUrl.startsWith('magnet:')) {
        if (/[?&]tr=/i.test(magnetUrl) || !trackers.length) return magnetUrl;
        const sep = magnetUrl.includes('?') ? '&' : '?';
        return `${magnetUrl}${sep}${trackers.slice(0, 10).map((t) => `tr=${encodeURIComponent(t)}`).join('&')}`;
    }
    if (!infoHash) return magnetUrl;
    const dn = title ? `&dn=${encodeURIComponent(title)}` : '';
    const tr = trackers.slice(0, 10).map((t) => `&tr=${encodeURIComponent(t)}`).join('');
    return `magnet:?xt=urn:btih:${infoHash}${dn}${tr}`;
}

function buildDownloadIndex(downloadsManager, library) {
    const onServer = library && typeof library.imdbIdsOnServer === 'function' ? library.imdbIdsOnServer() : new Set();
    const byImdb = new Map();
    const byHash = new Map();
    const all = downloadsManager && downloadsManager.downloads ? Object.values(downloadsManager.downloads) : [];
    for (const d of all) {
        if (!d || d.status === 'missing') continue;
        const entry = { status: d.status, progress: d.progress || 0, organized: !!d.organizedAt };
        if (d.hashString) byHash.set(String(d.hashString).toLowerCase(), entry);
        if (d.imdbId) byImdb.set(String(d.imdbId).toLowerCase(), entry);
    }
    return { onServer, byImdb, byHash };
}

function annotateStatus(items, idx) {
    return items.map((item) => {
        const imdb = item.imdbId ? String(item.imdbId).toLowerCase() : null;
        const hash = item.infoHash ? String(item.infoHash).toLowerCase() : null;
        const dl = (hash && idx.byHash.get(hash)) || (imdb && idx.byImdb.get(imdb)) || null;
        const onServer = Boolean((imdb && idx.onServer.has(imdb)) || (dl && dl.status === 'completed'));
        const downloading = Boolean(dl && dl.status === 'downloading');
        return {
            ...item,
            onServer,
            serverStatus: {
                onServer,
                downloading,
                paused: Boolean(dl && dl.status === 'paused'),
                progress: dl ? Math.round((dl.progress || 0) * 100) : 0,
            },
        };
    });
}

function annotateQuality(items, qualityStore, type = 'movie') {
    if (!qualityStore || typeof qualityStore.resolve !== 'function' || !items.length) return items;
    let profile = null;
    try {
        profile = qualityStore.resolve();
    } catch (_) {
        return items;
    }
    if (!profile || !profile.config) return items;
    const streams = items.map((r) => ({
        name: r.indexer || '',
        title: r.title,
        seeders: r.seeders,
        behaviorHints: r.size > 0 ? { videoSize: r.size } : undefined,
    }));
    const kind = type === 'series' ? 'episode' : 'movie';
    let bestIdx = -1;
    try {
        const picked = pickBestQuality(profile.config, streams, type);
        bestIdx = picked && picked.picked ? picked.picked.index : -1;
    } catch (_) { /* ignore */ }

    return items.map((r, i) => {
        let ev = null;
        try {
            const info = parseStreamInfo(streams[i]);
            ev = evaluateQuality(profile.config, info, r.parsed && r.parsed.type === 'series' ? 'episode' : kind);
        } catch (_) { /* ignore */ }
        return {
            ...r,
            qualityMatch: {
                best: i === bestIdx,
                accepted: ev ? !!ev.accepted : true,
                score: ev && Number.isFinite(ev.score) ? Math.round(ev.score) : 0,
                profileName: profile.name || null,
            },
        };
    });
}

function registerTorrentsRoutes(app, { prowlarr, charts, trending, settings, staging, packFiles, auth, downloadsManager, library, quality, probeMany, db, log }) {
    const notKids = (req, res, next) => (req.profile && (req.profile.is_kid || req.profile.isKid) ? res.status(403).json({ error: 'kids_restricted' }) : next());
    const guard = auth.requireProfile ? [auth.requireProfile, notKids] : [notKids];
    const adminGuard = [auth.requireAdmin];

    const fail = (res, e) => {
        const status = e.status || 500;
        if (status >= 500 && log && log.error) log.error('[torrents]', e.message);
        res.status(status).json({ error: e.message || 'error' });
    };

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

    app.get('/api/torrents/status', async (req, res) => {
        res.set('Cache-Control', 'private, no-store');
        try {
            const st = await prowlarr.status();
            const isAdmin = req.login && auth.adminFor ? auth.adminFor(req.login.email, req.profile && req.profile.id) : false;
            const cfg = settings.get();
            const disk = staging && typeof staging.diskStats === 'function' ? staging.diskStats(cfg.stagingDir) : null;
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
                disk,
                folders: {
                    stagingDir: cfg.stagingDir,
                    moviesDir: cfg.moviesDir,
                    tvDir: cfg.tvDir,
                    organizeMode: cfg.organizeMode,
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

    app.get('/api/torrents/staging', ...adminGuard, (_req, res) => {
        res.set('Cache-Control', 'private, no-store');
        if (!staging) return res.json({ mode: 'preview', items: [] });
        res.json(staging.planStaged());
    });

    app.post('/api/torrents/staging/organize', ...adminGuard, async (req, res) => {
        try {
            if (!staging) return res.status(503).json({ error: 'staging_unavailable' });
            const b = req.body || {};
            const result = await staging.organize({
                ids: Array.isArray(b.ids) ? b.ids : null,
                modeOverride: b.mode === 'move' || b.mode === 'hardlink' ? b.mode : null,
            });
            db.audit(req.login.email, null, 'torrents.staging_organize', { mode: result.mode, movedTotal: result.movedTotal });
            res.json(result);
        } catch (e) { fail(res, e); }
    });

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
            const idx = buildDownloadIndex(downloadsManager, library);
            const annotated = annotateStatus(cached.items, idx).map((g) => ({
                ...g,
                releases: annotateQuality(g.releases || [], quality, g.type),
            }));
            res.json({
                category: requested,
                label: active ? active.label : requested,
                categories: cats,
                updatedAt: cached.updatedAt,
                refreshing: trending.isRefreshing(),
                configured: prowlarr.configured() || (charts && charts.configured()),
                items: annotated,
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
            const hideCam = /^(1|true|yes)$/i.test(String(req.query.hideCam || ''));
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
            if (category === 'movies') {
                items = items.filter((r) => {
                    const isAnimeCat = r.categories.some((c) => c === 5070 || c === 127720 || c === 140679);
                    return !isAnimeCat && r.parsed.episode === null && r.parsed.season === null;
                });
            }
            if (minSeeders > 0) items = items.filter((r) => r.seeders >= minSeeders);
            if (hideCam) items = items.filter((r) => !r.parsed.isCam);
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
            const idx = buildDownloadIndex(downloadsManager, library);
            items = annotateQuality(annotateStatus(items, idx), quality, category === 'tv' ? 'series' : 'movie');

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
            const seasonParam = req.query.season;
            const season = seasonParam !== undefined && seasonParam !== '' && seasonParam !== 'all' ? Number(seasonParam) : null;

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
            const seasonSet = new Set();
            for (const r of items) {
                if (Number.isInteger(r.parsed.season) && r.parsed.season > 0 && r.parsed.season < 100) {
                    seasonSet.add(r.parsed.season);
                }
            }
            if (season !== null && Number.isInteger(season) && season > 0) {
                const matchSeason = items.filter((r) => (
                    r.parsed.season === season
                    || (r.parsed.season !== null && r.parsed.seasonEnd !== null && season >= r.parsed.season && season <= r.parsed.seasonEnd)
                    || (r.parsed.isComplete && !r.parsed.season)
                ));
                items = matchSeason;
            }
            const idx = buildDownloadIndex(downloadsManager, library);
            const packs = annotateQuality(annotateStatus(sortReleases(items.filter((r) => r.parsed.isPack), 'seeders').slice(0, 25), idx), quality, type);
            const singles = annotateQuality(annotateStatus(sortReleases(items.filter((r) => !r.parsed.isPack), 'seeders').slice(0, 45), idx), quality, type);

            res.json({
                query: q,
                type,
                imdbId,
                seasons: [...seasonSet].sort((a, b) => a - b),
                packs: packs.map(sanitizeReleaseOut),
                releases: singles.map(sanitizeReleaseOut),
            });
        } catch (e) { fail(res, e); }
    });

    app.post('/api/torrents/probe', ...guard, async (req, res) => {
        res.set('Cache-Control', 'private, no-store');
        try {
            if (typeof probeMany !== 'function') return res.json({ health: {} });
            const rawHashes = req.body && Array.isArray(req.body.hashes) ? req.body.hashes : [];
            const hashes = [...new Set(rawHashes.map((h) => String(h || '').toLowerCase()).filter((h) => /^[a-f0-9]{40}$/.test(h)))].slice(0, 12);
            if (!hashes.length) return res.json({ health: {} });
            const health = await probeMany(hashes);
            res.json({ health: health || {} });
        } catch (e) { fail(res, e); }
    });

    app.post('/api/torrents/pack-files', ...guard, async (req, res) => {
        res.set('Cache-Control', 'private, no-store');
        try {
            if (!packFiles) return res.status(503).json({ error: 'pack_files_unavailable' });
            const b = req.body || {};
            const magnet = await resolveReleaseMagnet({
                title: String(b.title || 'Pack'),
                magnetUrl: b.magnetUrl,
                infoHash: b.infoHash,
                downloadUrl: b.downloadUrl,
                infoUrl: b.infoUrl,
            });
            const parsed = parseMagnetDetails(magnet, b.infoHash);
            if (!parsed.infoHash) return res.status(422).json({ error: 'no_infohash', message: 'Could not resolve torrent hash.' });
            const result = await packFiles.listFiles(parsed.infoHash, parsed.sources);
            res.json({ ...result, sources: parsed.sources });
        } catch (e) { fail(res, e); }
    });

    app.post('/api/torrents/resolve', ...guard, async (req, res) => {
        res.set('Cache-Control', 'private, no-store');
        const t0 = Date.now();
        try {
            const b = req.body || {};
            const title = String(b.title || 'Media').slice(0, 200);
            const indexer = b.indexer ? String(b.indexer).slice(0, 40) : 'unknown';
            const magnet = await resolveReleaseMagnet({
                title,
                magnetUrl: b.magnetUrl,
                infoHash: b.infoHash,
                downloadUrl: b.downloadUrl,
                infoUrl: b.infoUrl,
            });
            const parsed = parseMagnetDetails(magnet, b.infoHash);
            if (!parsed.infoHash) {
                if (log && log.warn) log.warn(`[torrents] resolve failed (no_infohash) indexer=${indexer} ms=${Date.now() - t0}`);
                return res.status(422).json({ error: 'no_infohash', message: 'Could not resolve a playable torrent hash for this release.' });
            }
            const trackerCount = parsed.sources.filter((s) => s.startsWith('tracker:')).length;
            if (log && log.info) log.info(`[torrents] resolve ok indexer=${indexer} hash=${parsed.infoHash.slice(0, 8)} trackers=${trackerCount} ms=${Date.now() - t0}`);
            res.json({
                magnetUrl: withTrackersMagnet(magnet, parsed.infoHash, title, parsed.sources),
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
            const cfg = settings.get();

            // Disk-space guard before queueing (bypassable only with force: true).
            const sizeBytes = Number(b.size) || 0;
            if (!b.force && sizeBytes > 0 && staging && typeof staging.diskStats === 'function') {
                const disk = staging.diskStats(cfg.stagingDir);
                const reserveBytes = (cfg.minFreeGB || 0) * 1e9;
                if (disk && disk.freeBytes > 0 && sizeBytes + reserveBytes > disk.freeBytes) {
                    const neededGB = Math.round(((sizeBytes + reserveBytes) / 1e9) * 10) / 10;
                    return res.status(409).json({
                        error: 'insufficient_space',
                        freeGB: disk.freeGB,
                        neededGB,
                        message: `Low disk space: ${disk.freeGB} GB free on ${disk.path}, need ${neededGB} GB (including ${cfg.minFreeGB} GB reserve).`,
                    });
                }
            }

            const resolvedMag = await resolveReleaseMagnet({
                title: String(b.title || title),
                magnetUrl: b.magnetUrl,
                infoHash: b.infoHash,
                downloadUrl: b.downloadUrl,
                infoUrl: b.infoUrl,
            });
            if (!resolvedMag) return res.status(422).json({ error: 'no_magnet', message: 'Release has no magnet link or torrent URL.' });
            const parsedMag = parseMagnetDetails(resolvedMag, b.infoHash);
            const magnet = withTrackersMagnet(resolvedMag, parsedMag.infoHash, String(b.title || title), parsedMag.sources);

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

module.exports = { registerTorrentsRoutes, parseMagnetDetails };
