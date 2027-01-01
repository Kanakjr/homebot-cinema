'use strict';
// Local SQLite persistence for the "foryou" recommendation plugin.
// All tables are prefixed with `foryou_` and versioned via ctx.db.migrate.

const { savedItems } = require('../../../server/sdk');
const { normalizeBase } = require('./base');

const ID_RE = /^tt\d{1,10}$/;

const MIGRATIONS = [
    `CREATE TABLE foryou_titles (
        imdb_id        TEXT PRIMARY KEY,
        tmdb_id        INTEGER,
        type           TEXT NOT NULL CHECK (type IN ('movie', 'series')),
        name           TEXT NOT NULL,
        year           INTEGER,
        poster         TEXT,
        backdrop       TEXT,
        rating         REAL,
        votes          INTEGER NOT NULL DEFAULT 0,
        popularity     REAL NOT NULL DEFAULT 0,
        language       TEXT,
        runtime_min    INTEGER,
        overview       TEXT,
        kid_safe       INTEGER,
        genres_json    TEXT NOT NULL DEFAULT '[]',
        keywords_json  TEXT NOT NULL DEFAULT '[]',
        directors_json TEXT NOT NULL DEFAULT '[]',
        cast_json      TEXT NOT NULL DEFAULT '[]',
        recs_json      TEXT NOT NULL DEFAULT '[]',
        enriched       INTEGER NOT NULL DEFAULT 0,
        updated_at     INTEGER NOT NULL
    )`,
    'CREATE INDEX foryou_titles_type ON foryou_titles (type, enriched, updated_at)',
    `CREATE TABLE foryou_feedback (
        profile_id INTEGER NOT NULL,
        imdb_id    TEXT NOT NULL,
        type       TEXT NOT NULL CHECK (type IN ('movie', 'series')),
        signal     INTEGER NOT NULL CHECK (signal IN (-1, 0, 1)),
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (profile_id, imdb_id)
    )`,
    'CREATE INDEX foryou_feedback_profile ON foryou_feedback (profile_id, signal, updated_at)',
    `CREATE TABLE foryou_prefs (
        profile_id  INTEGER PRIMARY KEY,
        seed_salt   INTEGER NOT NULL DEFAULT 0,
        config_json TEXT NOT NULL DEFAULT '{}',
        updated_at  INTEGER NOT NULL
    )`,
    `CREATE TABLE foryou_cache (
        cache_key    TEXT PRIMARY KEY,
        fingerprint  TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        built_at     INTEGER NOT NULL
    )`,
    `CREATE TABLE foryou_base (
        profile_id  INTEGER PRIMARY KEY,
        base_json   TEXT NOT NULL,
        primed_json TEXT NOT NULL DEFAULT '{}',
        primed_at   INTEGER NOT NULL DEFAULT 0,
        updated_at  INTEGER NOT NULL
    )`,
    `CREATE TABLE foryou_trending (
        imdb_id    TEXT PRIMARY KEY,
        rank       INTEGER NOT NULL,
        fetched_at INTEGER NOT NULL
    )`,
];

function safeJson(raw, fallback) {
    if (!raw) return fallback;
    try { return JSON.parse(raw); } catch (_) { return fallback; }
}

function shapeTitle(row) {
    if (!row) return null;
    const genres = safeJson(row.genres_json, []);
    return {
        id: row.imdb_id,
        tmdbId: row.tmdb_id || null,
        type: row.type,
        name: row.name,
        year: row.year || null,
        poster: row.poster || null,
        backdrop: row.backdrop || null,
        rating: Number(row.rating) || 0,
        votes: Number(row.votes) || 0,
        popularity: Number(row.popularity) || 0,
        language: row.language || null,
        runtimeMin: row.runtime_min || null,
        overview: row.overview || '',
        kidSafe: row.kid_safe === null || row.kid_safe === undefined ? null : row.kid_safe === 1,
        genres,
        genreIds: genres.map((g) => (typeof g === 'object' ? g.id : g)).filter(Number.isInteger),
        keywords: safeJson(row.keywords_json, []),
        directors: safeJson(row.directors_json, []),
        cast: safeJson(row.cast_json, []),
        recs: safeJson(row.recs_json, []),
        enriched: row.enriched === 1,
        updatedAt: row.updated_at,
    };
}

function createStore({ raw, now = () => Date.now(), kidSafe }) {
    const selTitle = raw.prepare('SELECT * FROM foryou_titles WHERE imdb_id = ?');
    const selPool = raw.prepare('SELECT * FROM foryou_titles ORDER BY popularity DESC, votes DESC, rating DESC LIMIT ?');
    const cntPool = raw.prepare('SELECT COUNT(*) AS n, MAX(updated_at) AS max_ts FROM foryou_titles');
    const upsertRich = raw.prepare(`INSERT INTO foryou_titles
        (imdb_id, tmdb_id, type, name, year, poster, backdrop, rating, votes, popularity, language, runtime_min, overview, kid_safe,
         genres_json, keywords_json, directors_json, cast_json, recs_json, enriched, updated_at)
        VALUES (@imdb_id, @tmdb_id, @type, @name, @year, @poster, @backdrop, @rating, @votes, @popularity, @language, @runtime_min,
                @overview, @kid_safe, @genres_json, @keywords_json, @directors_json, @cast_json, @recs_json, 1, @updated_at)
        ON CONFLICT(imdb_id) DO UPDATE SET
            tmdb_id = COALESCE(excluded.tmdb_id, tmdb_id),
            type = excluded.type,
            name = excluded.name,
            year = COALESCE(excluded.year, year),
            poster = COALESCE(excluded.poster, poster),
            backdrop = COALESCE(excluded.backdrop, backdrop),
            rating = excluded.rating,
            votes = excluded.votes,
            popularity = MAX(popularity, excluded.popularity),
            language = COALESCE(excluded.language, language),
            runtime_min = COALESCE(excluded.runtime_min, runtime_min),
            overview = CASE WHEN length(excluded.overview) > 0 THEN excluded.overview ELSE overview END,
            kid_safe = excluded.kid_safe,
            genres_json = excluded.genres_json,
            keywords_json = excluded.keywords_json,
            directors_json = excluded.directors_json,
            cast_json = excluded.cast_json,
            recs_json = excluded.recs_json,
            enriched = 1,
            updated_at = excluded.updated_at`);

    const upsertBasicStmt = raw.prepare(`INSERT INTO foryou_titles
        (imdb_id, tmdb_id, type, name, year, poster, backdrop, rating, votes, popularity, language, runtime_min, overview, kid_safe,
         genres_json, keywords_json, directors_json, cast_json, recs_json, enriched, updated_at)
        VALUES (@imdb_id, @tmdb_id, @type, @name, @year, @poster, NULL, @rating, @votes, @popularity, @language, NULL,
                @overview, @kid_safe, @genres_json, '[]', '[]', '[]', '[]', 0, @updated_at)
        ON CONFLICT(imdb_id) DO UPDATE SET
            tmdb_id = COALESCE(excluded.tmdb_id, tmdb_id),
            name = CASE WHEN length(excluded.name) > 0 THEN excluded.name ELSE name END,
            year = COALESCE(excluded.year, year),
            poster = COALESCE(excluded.poster, poster),
            rating = CASE WHEN excluded.rating > 0 THEN excluded.rating ELSE rating END,
            votes = MAX(votes, excluded.votes),
            popularity = MAX(popularity, excluded.popularity),
            language = COALESCE(excluded.language, language),
            overview = CASE WHEN length(overview) = 0 THEN excluded.overview ELSE overview END,
            kid_safe = CASE WHEN kid_safe IS NULL THEN excluded.kid_safe ELSE kid_safe END,
            genres_json = CASE WHEN enriched = 0 AND excluded.genres_json != '[]' THEN excluded.genres_json ELSE genres_json END,
            updated_at = CASE WHEN enriched = 0 THEN excluded.updated_at ELSE updated_at END`);

    const selFeedback = raw.prepare('SELECT imdb_id, type, signal, updated_at FROM foryou_feedback WHERE profile_id = ?');
    const putFeedback = raw.prepare(`INSERT INTO foryou_feedback (profile_id, imdb_id, type, signal, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(profile_id, imdb_id) DO UPDATE SET type = excluded.type, signal = excluded.signal, updated_at = excluded.updated_at`);
    const delFeedback = raw.prepare('DELETE FROM foryou_feedback WHERE profile_id = ? AND imdb_id = ?');
    const selBlob = raw.prepare('SELECT updated_at FROM profile_blobs WHERE profile_id = ? AND key = ?');
    const selCache = raw.prepare('SELECT fingerprint, payload_json, built_at FROM foryou_cache WHERE cache_key = ?');
    const putCache = raw.prepare(`INSERT INTO foryou_cache (cache_key, fingerprint, payload_json, built_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(cache_key) DO UPDATE SET fingerprint = excluded.fingerprint, payload_json = excluded.payload_json, built_at = excluded.built_at`);
    const delOldCache = raw.prepare('DELETE FROM foryou_cache WHERE built_at < ?');
    const delProfileCache = raw.prepare('DELETE FROM foryou_cache WHERE cache_key LIKE ?');
    const selPrefs = raw.prepare('SELECT seed_salt, config_json, updated_at FROM foryou_prefs WHERE profile_id = ?');
    const putPrefs = raw.prepare(`INSERT INTO foryou_prefs (profile_id, seed_salt, config_json, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(profile_id) DO UPDATE SET seed_salt = excluded.seed_salt, config_json = excluded.config_json, updated_at = excluded.updated_at`);

    function getTitle(imdbId) {
        return ID_RE.test(String(imdbId || '')) ? shapeTitle(selTitle.get(imdbId)) : null;
    }

    function getTitles(imdbIds) {
        const list = [...new Set((imdbIds || []).filter((id) => ID_RE.test(String(id || ''))))];
        const out = new Map();
        for (const id of list) {
            const row = selTitle.get(id);
            if (row) out.set(id, shapeTitle(row));
        }
        return out;
    }

    function listPool({ limit = 600 } = {}) {
        return selPool.all(limit).map(shapeTitle);
    }

    function poolStats() {
        const r = cntPool.get();
        return { count: Number(r && r.n) || 0, maxUpdatedAt: Number(r && r.max_ts) || 0 };
    }

    function upsertRichTitle(prof) {
        if (!prof || !ID_RE.test(String(prof.id || ''))) return;
        const genreIds = Array.isArray(prof.genreIds)
            ? prof.genreIds
            : (Array.isArray(prof.genres) ? prof.genres.map((g) => g.id).filter(Number.isInteger) : []);
        const recIds = [
            ...((prof.recommendations || []).map((r) => r && r.id).filter((id) => ID_RE.test(String(id || '')))),
            ...((prof.similar || []).map((r) => r && r.id).filter((id) => ID_RE.test(String(id || '')))),
        ].filter((id, i, a) => id !== prof.id && a.indexOf(id) === i).slice(0, 28);
        const ks = genreIds.length ? (kidSafe(prof.type, genreIds) ? 1 : 0) : null;
        upsertRich.run({
            imdb_id: prof.id,
            tmdb_id: prof.tmdbId || null,
            type: prof.type === 'series' ? 'series' : 'movie',
            name: String(prof.name || '').slice(0, 200),
            year: Number.isInteger(prof.year) ? prof.year : null,
            poster: prof.poster || null,
            backdrop: prof.backdrop || null,
            rating: Number(prof.rating) || 0,
            votes: Number(prof.votes) || 0,
            popularity: Number(prof.popularity) || 0,
            language: prof.language || null,
            runtime_min: Number.isInteger(prof.runtimeMin) ? prof.runtimeMin : null,
            overview: String(prof.overview || '').slice(0, 500),
            kid_safe: ks,
            genres_json: JSON.stringify(prof.genres || []),
            keywords_json: JSON.stringify(prof.keywords || []),
            directors_json: JSON.stringify(prof.directors || []),
            cast_json: JSON.stringify(prof.cast || []),
            recs_json: JSON.stringify(recIds),
            updated_at: now(),
        });
    }

    function upsertBasicItems(items, genreLookup = new Map()) {
        const ts = now();
        for (const it of items || []) {
            if (!it || !ID_RE.test(String(it.id || ''))) continue;
            const type = it.type === 'series' ? 'series' : 'movie';
            const gids = Array.isArray(it.genreIds) ? it.genreIds.filter(Number.isInteger) : [];
            const genres = gids.map((id) => ({ id, name: genreLookup.get(`${type}:${id}`) || '' }));
            const ks = gids.length ? (kidSafe(type, gids) ? 1 : 0) : null;
            upsertBasicStmt.run({
                imdb_id: it.id,
                tmdb_id: it.tmdbId || null,
                type,
                name: String(it.name || it.title || '').slice(0, 200),
                year: Number.isInteger(it.year) ? it.year : null,
                poster: it.poster || null,
                rating: Number(it.rating) || 0,
                votes: Number(it.votes) || 0,
                popularity: Number(it.popularity) || 0,
                language: it.language || null,
                overview: String(it.overview || '').slice(0, 500),
                kid_safe: ks,
                genres_json: JSON.stringify(genres),
                updated_at: ts,
            });
        }
    }

    function getFeedbackMap(profileId) {
        const rows = selFeedback.all(profileId);
        const map = new Map();
        for (const r of rows) {
            if (r.signal === 0) continue;
            map.set(r.imdb_id, { imdbId: r.imdb_id, type: r.type, signal: r.signal, updatedAt: r.updated_at });
        }
        return map;
    }

    function setFeedback(profileId, { imdbId, type, signal }) {
        if (!ID_RE.test(String(imdbId || ''))) throw Object.assign(new Error('invalid_imdb_id'), { status: 400 });
        if (type !== 'movie' && type !== 'series') throw Object.assign(new Error('invalid_type'), { status: 400 });
        if (![-1, 0, 1].includes(signal)) throw Object.assign(new Error('invalid_signal'), { status: 400 });
        const ts = now();
        if (signal === 0) delFeedback.run(profileId, imdbId);
        else putFeedback.run(profileId, imdbId, type, signal, ts);
        clearProfileCache(profileId);
        return { imdbId, type, signal, updatedAt: ts };
    }

    function listFeedback(profileId) {
        const rows = raw.prepare(`
            SELECT f.imdb_id, f.type, f.signal, f.updated_at, t.name, t.year, t.poster, t.rating
            FROM foryou_feedback f
            LEFT JOIN foryou_titles t ON t.imdb_id = f.imdb_id
            WHERE f.profile_id = ? AND f.signal IN (-1, 1)
            ORDER BY f.updated_at DESC
        `).all(profileId);
        const shape = (r) => ({
            id: r.imdb_id,
            type: r.type,
            signal: r.signal,
            name: r.name || r.imdb_id,
            year: r.year || null,
            poster: r.poster || null,
            rating: Number(r.rating) || 0,
            updatedAt: r.updated_at,
        });
        return {
            liked: rows.filter((r) => r.signal === 1).map(shape),
            dismissed: rows.filter((r) => r.signal === -1).map(shape),
        };
    }

    function readSavedItems(profileId) {
        const saved = savedItems(raw, profileId)
            .filter((item) => ID_RE.test(String(item._id || '')) && (item.type === 'movie' || item.type === 'series'))
            .map((item) => ({
                id: item._id,
                type: item.type,
                name: String(item.name || '').slice(0, 120),
                poster: typeof item.poster === 'string' ? item.poster : null,
                mtime: Date.parse(item._mtime || '') || 0,
            }))
            .sort((a, b) => b.mtime - a.mtime);
        const blobStamp = ['library', 'library_recent'].map((key) => selBlob.get(profileId, key)).filter(Boolean).map((row) => row.updated_at).join('|');
        return { saved, blobStamp };
    }

    function getCache(cacheKey, fingerprint, maxAgeMs) {
        const row = selCache.get(cacheKey);
        if (!row) return null;
        if (row.fingerprint !== fingerprint) return null;
        if (now() - row.built_at > maxAgeMs) return null;
        return safeJson(row.payload_json, null);
    }

    /** maxAgeMs: rows older than getCache accepts are dropped, or every new exclude list would leave one for ever */
    function setCache(cacheKey, fingerprint, payload, maxAgeMs) {
        if (maxAgeMs) delOldCache.run(now() - maxAgeMs);
        putCache.run(cacheKey, fingerprint, JSON.stringify(payload), now());
    }

    function clearProfileCache(profileId) {
        delProfileCache.run(`${profileId}:%`);
    }

    const selBase = raw.prepare('SELECT * FROM foryou_base WHERE profile_id = ?');
    const putBase = raw.prepare(`INSERT INTO foryou_base (profile_id, base_json, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(profile_id) DO UPDATE SET base_json = excluded.base_json, updated_at = excluded.updated_at, primed_at = 0`);

    function getBase(profileId) {
        const row = selBase.get(profileId);
        if (!row) return null;
        return {
            base: normalizeBase(safeJson(row.base_json, {})),
            primed: safeJson(row.primed_json, {}),
            primedAt: row.primed_at,
            updatedAt: row.updated_at,
        };
    }

    function setBase(profileId, input) {
        const base = normalizeBase(input);
        putBase.run(profileId, JSON.stringify(base), now());
        clearProfileCache(profileId);
        return base;
    }

    /** stamp: the updatedAt of the base that was primed; a newer edit stays unprimed */
    function setPrimed(profileId, stamp, primed) {
        raw.prepare('UPDATE foryou_base SET primed_json = ?, primed_at = ? WHERE profile_id = ? AND updated_at = ?')
            .run(JSON.stringify(primed), now(), profileId, stamp);
    }

    function deleteBase(profileId) {
        raw.prepare('DELETE FROM foryou_base WHERE profile_id = ?').run(profileId);
        clearProfileCache(profileId);
    }

    function setTrending(ids) {
        if (!ids.length) return;
        raw.exec('DELETE FROM foryou_trending');
        const put = raw.prepare('INSERT OR IGNORE INTO foryou_trending (imdb_id, rank, fetched_at) VALUES (?, ?, ?)');
        ids.forEach((id, rank) => put.run(id, rank, now()));
    }

    function getTrending() {
        const rows = raw.prepare('SELECT imdb_id, fetched_at FROM foryou_trending ORDER BY rank').all();
        return { ids: rows.map((r) => r.imdb_id), fetchedAt: rows.length ? rows[0].fetched_at : 0 };
    }

    function getSeedSalt(profileId) {
        const row = selPrefs.get(profileId);
        return row ? Number(row.seed_salt) || 0 : 0;
    }

    function bumpSeedSalt(profileId) {
        const cur = selPrefs.get(profileId);
        const next = ((cur && Number(cur.seed_salt)) || 0) + 1;
        putPrefs.run(profileId, next, (cur && cur.config_json) || '{}', now());
        clearProfileCache(profileId);
        return next;
    }

    return {
        getTitle,
        getTitles,
        listPool,
        poolStats,
        upsertRichTitle,
        upsertBasicItems,
        getFeedbackMap,
        setFeedback,
        listFeedback,
        readSavedItems,
        getCache,
        setCache,
        clearProfileCache,
        getSeedSalt,
        bumpSeedSalt,
        getBase,
        setBase,
        setPrimed,
        deleteBase,
        setTrending,
        getTrending,
    };
}

module.exports = { MIGRATIONS, createStore, safeJson };
