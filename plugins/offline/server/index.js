'use strict';
// Plugin "offline" (server): what the Mac app needs to take titles offline. See ../AGENTS.md.
//   POST /api/offline/fetch           the page asks the server to get videos it does not hold yet, the way Sentinel does
//                                     (stream addon, quality profile, live swarm, Transmission); answers each video's state
//   GET  /api/offline/videos?ids=     the app polls videos it waits for: 'library' (+ the entry to download), 'server'
//                                     (downloading there), 'searching', 'failed' (+ error) or 'none'
//   GET  /api/offline/subtitles/:fileId?langs=       subtitles to save beside a download
//   GET  /api/offline/subtitles/:fileId/:key?langs=  one of them, bytes as stored (the app picks the extension)
//        (&embedded=1 adds the text tracks inside the file, extracted as WebVTT for browsers: mpv reads them itself)
//   POST /api/offline/browser/:fileId  a copy a web browser can play and keep (browser.js): 'preparing' (+ progress),
//                                      'ready' (+ size, etag, mime) or 'failed' (+ error); starts the copy when needed
//   GET  /api/offline/browser/:fileId/file  that copy, with Range and If-Range (the browser resumes a dropped download)
// The app calls videos/subtitles with its Cloudflare sign-in only (no profile cookie): login, never requireProfile.
// Nothing here fetches an address a client names: subtitle keys stand for sources this server found itself.

const fs = require('fs');
const path = require('path');
const S = require('./subs');
const B = require('./browser');

const NO_STORE = 'private, no-store';
const MAX_VIDEOS = 60;
const MAX_SUB_BYTES = 5 * 1024 * 1024;
const OUTCOME_TTL_MS = 6 * 60 * 60 * 1000;
const GRAB_KEEP_MS = 90 * 24 * 60 * 60 * 1000;
const SUB_CACHE_MS = 10 * 60 * 1000;

const VIDEO_ID = /^tt\d{1,10}(:\d{1,4}:\d{1,5})?$/;

/** "tt123" or "tt123:1:2" -> { id, imdbId, season, episode } (numbers or null), else null. */
function parseVideoId(id) {
    const s = String(id || '');
    if (!VIDEO_ID.test(s)) return null;
    const [imdbId, season, episode] = s.split(':');
    return season === undefined ? { id: s, imdbId, season: null, episode: null } : { id: s, imdbId, season: Number(season), episode: Number(episode) };
}

const epTag = (s, e) => `S${String(s).padStart(2, '0')}E${String(e).padStart(2, '0')}`;

/** What the app downloads for a library file: the same fields the web UI's entryFor() sends. */
function entryOf(item, file) {
    const e = { fileId: file.id, size: file.size, name: file.name, title: item.title, type: item.type === 'series' ? 'series' : 'movie', libraryId: item.id };
    if (item.year !== null && item.year !== undefined) e.year = item.year;
    if (item.matched && item.imdbId) e.imdbId = item.imdbId;
    if (item.poster) e.poster = item.poster;
    if (file.season !== null && file.season !== undefined) e.season = file.season;
    if (file.episode !== null && file.episode !== undefined) e.episode = file.episode;
    if (file.resolution) e.resolution = file.resolution;
    if (file.codec) e.codec = file.codec;
    return e;
}

const text = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

/** Body of a response, refusing more than `max` bytes. */
async function readCapped(res, max) {
    const declared = Number(res.headers.get('content-length'));
    if (declared > max) throw new Error('too large');
    const chunks = [];
    let total = 0;
    for await (const c of res.body) {
        total += c.length;
        if (total > max) throw new Error('too large');
        chunks.push(Buffer.from(c));
    }
    return Buffer.concat(chunks);
}

function register(ctx) {
    const { app, auth, services, sdk } = ctx;
    const { asyncRoute } = sdk;
    const { library, downloads, sentinel, quality, probeMany } = services;
    const fetchImpl = services.fetch || fetch;
    const outcomes = new Map(); // videoId -> { state: 'searching'|'failed', error, at }: this server's own searches
    // videoId -> the download record this plugin queued for it. Records are keyed by torrent: when episodes share one
    // (a season pack), the record carries only the last episode's id, so the others are found through this table.
    ctx.db.migrate([
        `CREATE TABLE offline_grabs (
            video_id TEXT PRIMARY KEY,
            record_id TEXT NOT NULL,
            at INTEGER NOT NULL
        )`,
        // MP4 twins this plugin made for browsers (browser.js), deleted after a week without a download
        `CREATE TABLE offline_twins (
            path TEXT PRIMARY KEY,
            made_at INTEGER NOT NULL,
            used_at INTEGER NOT NULL
        )`,
    ]);
    const raw = ctx.db.raw;
    ctx.hooks.on('library.moved', (moves) => {
        for (const m of moves) raw.prepare('UPDATE OR REPLACE offline_twins SET path = ? WHERE path = ?').run(m.to, m.from);
    });
    raw.prepare('DELETE FROM offline_grabs WHERE at < ?').run(Date.now() - GRAB_KEEP_MS);
    const grabs = {
        get: (videoId) => { const r = raw.prepare('SELECT record_id FROM offline_grabs WHERE video_id = ?').get(videoId); return r ? r.record_id : null; },
        set: (videoId, recordId) => raw.prepare(`INSERT INTO offline_grabs (video_id, record_id, at) VALUES (?, ?, ?)
            ON CONFLICT(video_id) DO UPDATE SET record_id = excluded.record_id, at = excluded.at`).run(videoId, recordId, Date.now()),
    };
    const subCache = new Map(); // `${fileId}|${langs}|${embedded}` -> { at, list }
    const copies = B.createBrowserCopies({
        library, downloads, isInsideRoots: sdk.isInsideRoots, raw, dataPath: ctx.dataDir(), log: ctx.log,
        probe: services.ffprobe, ffmpeg: services.ffmpeg,
    });
    const subsRoot = path.join(ctx.dataDir(), 'subs') + path.sep;
    const sweep = () => { try { copies.sweep(); } catch (e) { ctx.log.warn('twin sweep failed:', e.message); } };
    const firstSweep = setTimeout(sweep, 60 * 1000);
    const sweeper = setInterval(sweep, 6 * 60 * 60 * 1000);
    if (firstSweep.unref) firstSweep.unref();
    if (sweeper.unref) sweeper.unref();
    let chain = Promise.resolve(); // searches run one at a time, across requests (the stream addon and probes are shared)

    const notKids = (req, res, next) => (req.profile && (req.profile.is_kid || req.profile.isKid) ? res.status(403).json({ error: 'kids_restricted' }) : next());

    async function get(url, ms, max) {
        const res = await fetchImpl(url, { signal: AbortSignal.timeout(ms), redirect: 'follow', headers: { accept: '*/*' } });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return readCapped(res, max);
    }

    /** The download record for a video: the newest one with its id (deleting and fetching again leaves the older record
     *  behind), else the one this plugin queued it into. 'missing' (gone from Transmission and from disk) counts as none. */
    function recordFor(videoId) {
        let best = null;
        for (const r of Object.values(downloads.downloads || {})) {
            if (r && r.mediaId === videoId && r.status !== 'missing' && (!best || String(r.addedAt || '') > String(best.addedAt || ''))) best = r;
        }
        if (best) return best;
        const id = grabs.get(videoId);
        const viaGrab = id && downloads.downloads ? downloads.downloads[id] : null;
        return viaGrab && viaGrab.status !== 'missing' ? viaGrab : null;
    }

    function stateOf(v) {
        const rec = recordFor(v.id);
        // in the library: through the download's own file first (its name may match another title, or none), then by id.
        // A finished record names the torrent's largest video: in a season pack that may be another episode.
        const own = rec && rec.status === 'completed' && rec.filePath ? library.fileByPath(rec.filePath) : null;
        const fits = own && (v.season === null || (own.file.season === v.season && own.file.episode === v.episode));
        const found = (fits && own) || library.findVideo(v.imdbId, v.season, v.episode);
        if (found) return { state: 'library', entry: entryOf(found.item, found.file) };
        if (rec && rec.status !== 'completed') {
            return { state: 'server', status: rec.status || 'downloading', progress: Number(rec.progress) || 0, size: rec.totalSize || null };
        }
        if (rec && rec.filePath && fs.existsSync(rec.filePath)) return { state: 'server', status: 'importing', progress: 1, size: rec.totalSize || null };
        const o = outcomes.get(v.id);
        if (o && Date.now() - o.at < OUTCOME_TTL_MS) return o.state === 'searching' ? { state: 'searching' } : { state: 'failed', error: o.error };
        return { state: 'none' };
    }

    async function searchOne(v, meta, profileId, login) {
        const fail = (error) => outcomes.set(v.id, { state: 'failed', error, at: Date.now() });
        try {
            const now = stateOf(v); // queued meanwhile by Sentinel, another click or another profile?
            if (now.state === 'library' || now.state === 'server') { outcomes.delete(v.id); return; }
            const type = v.season === null ? 'movie' : 'series';
            if (sentinel.streamAddonBase && !sentinel.streamAddonBase()) return fail('The server has no stream addon set (STREAM_ADDON_URL)');
            const streams = await sentinel.fetchStreams(type, v.id);
            if (!streams.length) return fail('No releases found for this yet');
            const profile = quality.resolve(profileId);
            if (!profile) return fail('Quality profiles are not set up on the server');
            const { r } = await sdk.chooseRelease({ profile, streams, type, probeMany });
            const record = await sdk.queueRelease({
                picked: r.picked,
                meta: {
                    type, imdbId: v.imdbId, mediaId: v.id, season: v.season, episode: v.episode, poster: meta.poster, year: meta.year,
                    title: type === 'series' ? `${meta.title} - ${epTag(v.season, v.episode)}` : meta.title,
                    showTitle: type === 'series' ? meta.title : undefined,
                },
                profile, downloadsManager: downloads, db: ctx.db, login, action: 'offline.grab',
            });
            if (record && record.id) grabs.set(v.id, record.id);
            outcomes.delete(v.id);
        } catch (e) {
            const body = e && e.body;
            if (body && body.error === 'no_match') return fail(`No release fits the quality profile “${body.profile.name}”`);
            if (body && body.error === 'no_live_swarm') return fail('No release has working peers right now: try again later');
            ctx.log.warn(`search for ${v.id} failed:`, e && e.message);
            return fail('The server could not search for this right now');
        }
        return undefined;
    }

    app.post('/api/offline/fetch', auth.requireProfile, notKids, asyncRoute(async (req, res) => {
        res.set('Cache-Control', NO_STORE);
        const b = req.body || {};
        const type = b.type === 'series' ? 'series' : 'movie';
        const imdbId = /^tt\d{1,10}$/.test(String(b.imdbId || '')) ? b.imdbId : null;
        if (!imdbId) return res.status(400).json({ error: 'imdbId must look like tt1234567' });
        const videos = type === 'movie' ? [parseVideoId(imdbId)]
            : (Array.isArray(b.episodes) ? b.episodes : []).slice(0, MAX_VIDEOS)
                .map((p) => (Array.isArray(p) ? parseVideoId(`${imdbId}:${p[0]}:${p[1]}`) : null)).filter(Boolean);
        if (!videos.length) return res.status(400).json({ error: 'no episodes given' });
        const meta = {
            title: text(b.title, 200) || imdbId,
            poster: /^https?:\/\//i.test(String(b.poster || '')) ? String(b.poster).slice(0, 2048) : null,
            year: Number.isInteger(b.year) ? b.year : null,
        };
        await Promise.resolve(downloads.listDownloads && downloads.listDownloads()).catch(() => null);
        const out = {};
        const todo = [];
        for (const v of videos) {
            const st = stateOf(v);
            if (st.state === 'none' || st.state === 'failed') {
                outcomes.set(v.id, { state: 'searching', at: Date.now() });
                todo.push(v);
                out[v.id] = { state: 'searching' };
            } else {
                out[v.id] = st;
            }
        }
        if (todo.length) {
            const login = req.login;
            const profileId = Number.isInteger(b.profileId) ? b.profileId : undefined;
            ctx.db.audit(login.email, null, 'offline.fetch', { imdbId, videos: todo.length });
            chain = chain.then(async () => { for (const v of todo) await searchOne(v, meta, profileId, login); }).catch(() => null);
        }
        return res.json({ videos: out });
    }));

    app.get('/api/offline/videos', auth.requireLogin, asyncRoute(async (req, res) => {
        res.set('Cache-Control', NO_STORE);
        const ids = [...new Set(String(req.query.ids || '').split(','))].map(parseVideoId).filter(Boolean).slice(0, 200);
        await Promise.resolve(downloads.listDownloads && downloads.listDownloads()).catch(() => null);
        const out = {};
        for (const v of ids) out[v.id] = stateOf(v);
        res.json({ videos: out });
    }));

    async function subtitleList(fileId, langs, embedded) {
        const ck = `${fileId}|${langs.join(',')}|${embedded ? 1 : 0}`;
        const hit = subCache.get(ck);
        if (hit && Date.now() - hit.at < SUB_CACHE_MS) return hit.list;
        const p = library.filePath(fileId);
        if (!p || !sdk.isInsideRoots(p)) return null;
        const candidates = S.sidecarsFor(p).filter((s) => sdk.isInsideRoots(s.path))
            .map((s) => ({ source: 'release', lang: s.lang, forced: s.forced, src: `file:${s.path}` }));
        if (embedded) {
            for (const s of copies.embeddedSubs(p) || []) candidates.push({ source: 'release', lang: s.lang, forced: s.forced, src: `vtt:${s.path}` });
        }
        const found = library.fileByPath(p);
        const item = found && found.item;
        const f = found && found.file;
        const type = item && item.type === 'series' ? 'series' : 'movie';
        if (item && item.matched && item.imdbId && langs.length && (type === 'movie' || (f.season !== null && f.episode !== null))) {
            const videoId = type === 'movie' ? item.imdbId : `${item.imdbId}:${f.season}:${f.episode}`;
            let size = null;
            try { size = fs.statSync(p).size; } catch (_) { /* gone meanwhile */ }
            const extra = { hash: S.osHash(p), size, filename: path.basename(p) };
            const bases = S.subtitleAddons(typeof services.addons === 'function' ? services.addons() : [], type);
            for (const base of bases) {
                let json = null;
                try { json = JSON.parse((await get(S.subtitlesUrl(base, type, videoId, extra), 12000, 2 * 1024 * 1024)).toString('utf8')); } catch (_) { /* addon down: try the next */ }
                for (const s of (json && Array.isArray(json.subtitles) ? json.subtitles : [])) {
                    const lang = S.normLang(s && s.lang);
                    if (lang && langs.includes(lang) && typeof s.url === 'string' && /^https?:\/\//i.test(s.url)) candidates.push({ source: 'addon', lang, src: `url:${s.url}` });
                }
            }
        }
        const list = S.choose(candidates, langs).map((c) => ({ key: S.keyOf(fileId, c.src), lang: c.lang, source: c.source, src: c.src }));
        subCache.set(ck, { at: Date.now(), list });
        return list;
    }

    app.get('/api/offline/subtitles/:fileId(\\d+)', auth.requireLogin, asyncRoute(async (req, res) => {
        res.set('Cache-Control', NO_STORE);
        const list = await subtitleList(Number(req.params.fileId), S.parseLangs(req.query.langs), req.query.embedded === '1');
        if (!list) return res.status(404).json({ error: 'not_found' });
        return res.json({ subtitles: list.map(({ key, lang, source }) => ({ key, lang, source })) });
    }));

    app.get('/api/offline/subtitles/:fileId(\\d+)/:key([0-9a-f]{24})', auth.requireLogin, asyncRoute(async (req, res) => {
        res.set('Cache-Control', NO_STORE);
        const list = await subtitleList(Number(req.params.fileId), S.parseLangs(req.query.langs), req.query.embedded === '1');
        const sub = list && list.find((s) => s.key === req.params.key);
        if (!sub) return res.status(404).json({ error: 'not_found' });
        try {
            let buf;
            if (sub.src.startsWith('file:')) {
                const p = sub.src.slice(5);
                if (!sdk.isInsideRoots(p) || fs.statSync(p).size > MAX_SUB_BYTES) return res.status(404).json({ error: 'not_found' });
                buf = fs.readFileSync(p);
            } else if (sub.src.startsWith('vtt:')) {
                const p = sub.src.slice(4);
                if (!p.startsWith(subsRoot) || fs.statSync(p).size > MAX_SUB_BYTES) return res.status(404).json({ error: 'not_found' });
                buf = fs.readFileSync(p);
            } else {
                buf = await get(sub.src.slice(4), 20000, MAX_SUB_BYTES);
            }
            return res.type('application/octet-stream').send(buf);
        } catch (e) {
            ctx.log.warn(`subtitle ${req.params.fileId}/${req.params.key} unavailable:`, e && e.message);
            return res.status(502).json({ error: 'unavailable' });
        }
    }));

    app.post('/api/offline/browser/:fileId(\\d+)', auth.requireLogin, asyncRoute(async (req, res) => {
        res.set('Cache-Control', NO_STORE);
        const st = await copies.status(Number(req.params.fileId)).catch((e) => ({ state: 'failed', error: e.message }));
        if (!st) return res.status(404).json({ error: 'not_found' });
        return res.json(st);
    }));

    app.get('/api/offline/browser/:fileId(\\d+)/file', auth.requireLogin, (req, res) => {
        const file = copies.fileFor(Number(req.params.fileId));
        if (!file) return res.status(404).set('Cache-Control', NO_STORE).json({ error: 'not_ready' });
        return B.sendFile(req, res, file, NO_STORE);
    });

    // S1: accept watch progress recorded offline by native apps, merging newer timestamps into the profile's sync blobs.
    const getBlob = raw.prepare('SELECT json FROM profile_blobs WHERE profile_id = ? AND key = ?');
    const putBlob = raw.prepare(`INSERT INTO profile_blobs (profile_id, key, json, updated_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(profile_id, key) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`);

    app.post('/api/offline/progress', auth.requireProfile, notKids, (req, res) => {
        res.set('Cache-Control', NO_STORE);
        const list = Array.isArray(req.body && req.body.items) ? req.body.items : null;
        if (!list) return res.status(400).json({ error: 'items_required' });
        const maxAt = Date.now() + 60 * 1000;
        const parsed = [];
        for (const it of list.slice(0, 200)) {
            if (!it || typeof it !== 'object') continue;
            const vid = parseVideoId(it.videoId);
            if (!vid) continue;
            const pos = Number(it.position);
            const dur = Number(it.duration);
            if (!Number.isFinite(pos) || pos < 0 || !Number.isFinite(dur) || dur < 0) continue;
            const rawAt = typeof it.at === 'number' ? it.at : Date.parse(String(it.at || ''));
            const at = Number.isFinite(rawAt) && rawAt > 0 ? Math.min(Math.round(rawAt), maxAt) : Date.now();
            const watched = Boolean(it.watched) || (dur > 0 && pos / dur >= 0.9);
            parsed.push({ vid, title: text(it.title, 120), pos, dur, watched, at });
        }
        if (!parsed.length) return res.json({ success: true, updated: 0 });

        const nowIso = new Date().toISOString();
        const readBucket = (key) => {
            const row = getBlob.get(req.profile.id, key);
            if (!row) return { uid: null, items: {} };
            try {
                const obj = JSON.parse(row.json);
                return obj && typeof obj === 'object' ? { ...obj, items: (obj.items && typeof obj.items === 'object') ? obj.items : {} } : { uid: null, items: {} };
            } catch (_) {
                return { uid: null, items: {} };
            }
        };
        const applyToItem = (bucket, entry, createIfMissing) => {
            const key = entry.vid.imdbId;
            const existing = bucket.items[key];
            if (!existing && !createIfMissing) return false;
            const prevState = (existing && existing.state && typeof existing.state === 'object') ? existing.state : {};
            const prevAt = Date.parse(prevState.lastWatched || '') || 0;
            if (prevAt > entry.at) return false;
            const iso = new Date(entry.at).toISOString();
            const offsetMs = Math.round(entry.pos * 1000);
            const durMs = Math.round(entry.dur * 1000);
            bucket.items[key] = {
                ...(existing || {
                    _id: key,
                    type: entry.vid.season !== null ? 'series' : 'movie',
                    name: entry.title || key,
                    poster: null,
                    removed: false,
                    temp: true,
                    _ctime: iso,
                }),
                _mtime: iso,
                removed: false,
                state: {
                    ...prevState,
                    lastWatched: iso,
                    timeOffset: offsetMs,
                    duration: durMs || Number(prevState.duration) || 0,
                    timeWatched: Math.max(Number(prevState.timeWatched) || 0, offsetMs),
                    overallTimeWatched: Math.max(Number(prevState.overallTimeWatched) || 0, offsetMs),
                    timesWatched: entry.watched ? Math.max(1, Number(prevState.timesWatched) || 0) : (Number(prevState.timesWatched) || 0),
                    flaggedWatched: entry.watched ? 1 : (Number(prevState.flaggedWatched) || 0),
                    video_id: entry.vid.id,
                    noNotif: Boolean(prevState.noNotif),
                },
            };
            return true;
        };

        const recent = readBucket('library_recent');
        const lib = readBucket('library');
        let recentDirty = false;
        let libDirty = false;
        let updated = 0;
        for (const entry of parsed) {
            const rHit = applyToItem(recent, entry, true);
            const lHit = applyToItem(lib, entry, false);
            if (rHit) { recentDirty = true; updated += 1; }
            if (lHit) libDirty = true;
        }
        if (recentDirty) putBlob.run(req.profile.id, 'library_recent', JSON.stringify(recent), nowIso);
        if (libDirty) putBlob.run(req.profile.id, 'library', JSON.stringify(lib), nowIso);
        return res.json({ success: true, updated });
    });

    return { stateOf, searchOne, copies, settle: () => chain, stop: () => { clearTimeout(firstSweep); clearInterval(sweeper); } };
}

module.exports = { register, parseVideoId, entryOf };
