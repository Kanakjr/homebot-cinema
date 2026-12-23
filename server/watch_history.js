'use strict';
// Watch history from the per-profile stremio-core buckets the browser syncs ("library" = saved titles,
// "library_recent" = recently watched), topped up from the app's play log. Shared by the AI copilot, For You, the
// assistant tools and the Google Drive tiering plan.

const ID_RE = /^tt\d+$/;

// Saving a title stamps lastWatched too, so a date alone does not mean it was ever played.
const PLAYED_MS = 30 * 1000;
// stremio-core flags a movie or episode watched past 70% of its length, and past 90% it is in the credits
const WATCHED_SHARE = 0.7;
const CREDITS_SHARE = 0.9;
// the library is stamped all through a play, so only a much later date on one side means another play
const SAME_PLAY_MS = 6 * 3600 * 1000;
const wasPlayed = (st) => (Number(st.timesWatched) || 0) > 0 || (Number(st.flaggedWatched) || 0) > 0
    || Math.max(Number(st.overallTimeWatched) || 0, Number(st.timeWatched) || 0, Number(st.timeOffset) || 0) >= PLAYED_MS;

/**
 * Watch history from the two stremio-core buckets the browser syncs ("library" = saved titles, "library_recent" = recently watched).
 * Newest first. `finished` / `progress` describe the last movie or episode watched; `everFinished` says something of
 * the title has been finished (a show's earlier episodes).
 * playedOnly: only what shows real signs of play, including titles watched without saving them (the app keeps those as removed).
 * plays: the play log's rows for the same profile (profilePlays), which keeps plays the synced library lost.
 */
function parseHistory(buckets, limit = 40, { playedOnly = false, plays = null } = {}) {
    const byId = new Map();
    for (const bucket of buckets || []) {
        const items = bucket && bucket.items && typeof bucket.items === 'object' ? bucket.items : {};
        for (const raw of Object.values(items)) {
            if (!raw || (raw.removed && !(playedOnly && raw.temp)) || !ID_RE.test(String(raw._id)) || (raw.type !== 'movie' && raw.type !== 'series')) continue;
            const st = raw.state || {};
            if (playedOnly && !wasPlayed(st)) continue;
            const last = Date.parse(st.lastWatched || '');
            if (!Number.isFinite(last)) continue;
            const m = typeof st.video_id === 'string' ? /^tt\d+:(\d+):(\d+)$/.exec(st.video_id) : null;
            const duration = Number(st.duration) || 0;
            const offset = Number(st.timeOffset) || 0;
            const progress = duration > 0 ? Math.min(1, offset / duration) : null;
            const flagged = (Number(st.flaggedWatched) || 0) > 0;
            const times = (Number(st.timesWatched) || 0) > 0;
            const credits = progress !== null && progress >= CREDITS_SHARE;
            const entry = {
                id: raw._id, type: raw.type, name: String(raw.name || '').slice(0, 120), poster: typeof raw.poster === 'string' ? raw.poster : null,
                lastWatched: last, season: m ? Number(m[1]) : null, episode: m ? Number(m[2]) : null, progress,
                // timesWatched counts every episode of a show, so it cannot finish the one in hand
                finished: flagged || credits || (raw.type === 'movie' && times),
                everFinished: times || flagged || credits,
            };
            const prev = byId.get(entry.id);
            if (!prev || prev.lastWatched < entry.lastWatched) byId.set(entry.id, entry);
        }
    }
    const entries = [...byId.values()];
    return (plays ? mergePlays(entries, plays) : entries.sort((a, b) => b.lastWatched - a.lastWatched)).slice(0, limit);
}

/** Play log rows as one entry per title: its newest play, every episode played and the time watched. */
function playEntries(plays) {
    const titles = new Map();
    for (const p of plays || []) {
        const at = Date.parse((p && p.startedAt) || '');
        // no IMDb id: a file opened by hand, whose name can be a release name
        if (!Number.isFinite(at) || !ID_RE.test(String(p.metaId)) || (p.type !== 'movie' && p.type !== 'series')) continue;
        if (!titles.has(p.metaId)) titles.set(p.metaId, []);
        titles.get(p.metaId).push({ ...p, at });
    }
    return [...titles.values()].map((rows) => {
        rows.sort((a, b) => b.at - a.at);
        const videos = new Map(); // newest first
        for (const p of rows) {
            const key = `${p.season}:${p.episode}`;
            const v = videos.get(key) || { season: p.season, episode: p.episode, ms: 0, length: 0, reached: 0 };
            const length = Number(p.durationMs) || 0;
            v.ms += Number(p.watchedMs) || 0;
            if (length > 0) {
                v.length = Math.max(v.length, length);
                v.reached = Math.max(v.reached, (Number(p.positionMs) || 0) / length);
            }
            videos.set(key, v);
        }
        const done = (v) => v.reached >= CREDITS_SHARE || (v.length > 0 && v.ms > v.length * WATCHED_SHARE);
        const last = rows[0];
        const length = Number(last.durationMs) || 0;
        const all = [...videos.values()];
        const numbered = (v) => Number.isInteger(v.season) && Number.isInteger(v.episode);
        return {
            id: last.metaId, type: last.type,
            name: String(rows.map((p) => p.name).find(Boolean) || '').slice(0, 120),
            poster: rows.map((p) => p.poster).find((x) => typeof x === 'string' && x) || null,
            lastWatched: last.at,
            season: numbered(last) ? last.season : null,
            episode: numbered(last) ? last.episode : null,
            progress: length > 0 ? Math.min(1, (Number(last.positionMs) || 0) / length) : null,
            finished: done(all[0]),
            everFinished: all.some(done),
            watchedMs: all.reduce((sum, v) => sum + v.ms, 0),
            episodes: all.filter(numbered).map((v) => ({ season: v.season, episode: v.episode })),
        };
    });
}

/**
 * Library history and the play log as one list, newest first. The log keeps plays the library lost and adds `episodes`
 * and `watchedMs`; its episode stands unless the library saw a clearly later play.
 */
function mergePlays(history, plays) {
    const byId = new Map((history || []).map((h) => [h.id, h]));
    for (const log of playEntries(plays)) {
        const lib = byId.get(log.id);
        if (!lib) {
            byId.set(log.id, log);
            continue;
        }
        const libraryLater = lib.lastWatched - log.lastWatched > SAME_PLAY_MS || (log.season === null && lib.season !== null);
        const logLater = log.lastWatched - lib.lastWatched > SAME_PLAY_MS;
        const same = lib.season === log.season && lib.episode === log.episode;
        const current = libraryLater ? lib : log;
        byId.set(log.id, {
            ...log,
            name: lib.name || log.name,
            poster: lib.poster || log.poster,
            lastWatched: Math.max(lib.lastWatched, log.lastWatched),
            season: current.season,
            episode: current.episode,
            // in one sitting the library has the finer position, and either side may know it was finished
            progress: libraryLater || (same && !logLater && lib.progress !== null) ? lib.progress : log.progress,
            finished: libraryLater ? lib.finished : log.finished || (same && !logLater && lib.finished),
            everFinished: lib.everFinished || log.everFinished,
        });
    }
    return [...byId.values()].sort((a, b) => b.lastWatched - a.lastWatched);
}

/** A profile's rows from the `nowplaying` plugin's play log, [] without it. Never without a profile: that is everyone's. */
function profilePlays(nowplaying, profileId) {
    if (!Number.isInteger(profileId) || !nowplaying || !nowplaying.history) return [];
    try {
        return nowplaying.history.history({ profileId, limit: 1000 }).items;
    } catch (_) {
        return [];
    }
}

/** History of one profile read from the profile_blobs table. */
function profileHistory(raw, profileId, limit, options) {
    const getBlob = raw.prepare('SELECT json FROM profile_blobs WHERE profile_id = ? AND key = ?');
    const read = (key) => {
        const row = getBlob.get(profileId, key);
        if (!row) return null;
        try { return JSON.parse(row.json); } catch (_) { return null; }
    };
    return parseHistory([read('library'), read('library_recent')], limit, options);
}

module.exports = { parseHistory, profileHistory, mergePlays, profilePlays };
