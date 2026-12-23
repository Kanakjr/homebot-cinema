'use strict';
// A profile's library: the two stremio-core buckets "library_recent" (the 200 titles touched last) and "library" (the rest;
// the core deletes it while there are 200 titles or fewer). Saved, removed and merely watched titles can be in either.
//
// mergeLibrary is shared: the server uses it when a browser syncs (POST /api/sync/library), and the browser when it starts
// (src/common/ssoManager.js), so both sides always agree on which copy of a title counts. Keep this file free of Node modules.

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const isBucket = (v) => isObject(v) && isObject(v.items);
const changedAt = (item) => Date.parse(item._mtime || '') || 0;

/**
 * Combines two copies of a library, each { library, library_recent } (buckets { uid, items } or null). Per title the copy
 * with the newest _mtime wins, and the incoming one on a tie. The title ends up only in the bucket its winning copy came
 * from: the core moves titles between the buckets without touching _mtime, so merging bucket by bucket would keep both.
 * A removed title stays in the buckets with removed: true, so a removal wins or loses like any other change.
 */
function mergeLibrary(stored, incoming) {
    const from = [stored, incoming].map((side) => (isObject(side) ? side : {}));
    const newest = new Map(); // id -> { key, item, at }
    for (const side of from) {
        // "library" second: when one side has two copies with the same time, the saved one wins over a merely watched one
        for (const key of ['library_recent', 'library']) {
            if (!isBucket(side[key])) continue;
            for (const [id, item] of Object.entries(side[key].items)) {
                if (!isObject(item)) continue;
                const at = changedAt(item);
                const prev = newest.get(id);
                if (!prev || at >= prev.at) newest.set(id, { key, item, at });
            }
        }
    }
    // the core ignores a bucket whose uid is not its profile's, so the incoming library decides
    const owner = [from[1].library_recent, from[1].library, from[0].library_recent, from[0].library].find(isBucket);
    const uid = (owner && owner.uid) || null;
    const bucket = (key) => {
        if (!from.some((side) => isBucket(side[key]))) return null;
        return { uid, items: Object.fromEntries([...newest].filter(([, v]) => v.key === key).map(([id, v]) => [id, v.item])) };
    };
    return { library: bucket('library'), library_recent: bucket('library_recent') };
}

/** Both buckets as stored for a profile; a missing or corrupt one is null. */
function readLibrary(raw, profileId) {
    const getBlob = raw.prepare('SELECT json FROM profile_blobs WHERE profile_id = ? AND key = ?');
    const read = (key) => {
        const row = getBlob.get(profileId, key);
        if (!row) return null;
        try { return JSON.parse(row.json); } catch (_) { return null; }
    };
    return { library: read('library'), library_recent: read('library_recent') };
}

/** Stores both buckets, or neither: a title can move from one to the other. */
function writeLibrary(raw, profileId, library, updatedAt) {
    const put = raw.prepare(`INSERT INTO profile_blobs (profile_id, key, json, updated_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(profile_id, key) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`);
    raw.exec('BEGIN');
    try {
        for (const key of ['library', 'library_recent']) {
            if (library[key]) put.run(profileId, key, JSON.stringify(library[key]), updatedAt);
        }
        raw.exec('COMMIT');
    } catch (e) {
        raw.exec('ROLLBACK');
        throw e;
    }
}

// Every field stremio-core 0.65.1 writes for a title added to the library; a malformed item can stop the app from starting.
const newItem = ({ id, type, name, poster }, now) => ({
    _id: id, name, type, poster: poster || null, posterShape: 'poster', removed: false, temp: false, _ctime: now, _mtime: now,
    state: {
        lastWatched: now, timeWatched: 0, timeOffset: 0, overallTimeWatched: 0, timesWatched: 0, flaggedWatched: 0,
        duration: 0, video_id: null, watched: null, noNotif: false,
    },
    behaviorHints: { defaultVideoId: type === 'movie' ? id : null, featuredVideoId: null, hasScheduledVideos: type === 'series' },
});

/**
 * Saves a title to a profile's library from the server side. title: { id, type, name, poster }.
 * Returns 'added' or 'already_saved'. A title that was watched or removed before keeps its watch state.
 */
function saveItem(raw, profileId, title, now = Date.now()) {
    const stored = readLibrary(raw, profileId);
    const current = mergeLibrary(stored, null);
    const prev = [current.library, current.library_recent].map((b) => b && b.items[title.id]).find(Boolean);
    if (prev && !prev.removed && !prev.temp) return 'already_saved';
    // newer than the copy it replaces even when the device that wrote that one runs ahead of this server
    const at = new Date(Math.max(now, prev ? changedAt(prev) + 1 : 0)).toISOString();
    const item = prev ? { ...prev, removed: false, temp: false, _mtime: at } : newItem(title, at);
    const uid = (current.library_recent || current.library || {}).uid || null;
    writeLibrary(raw, profileId, mergeLibrary(stored, { library: null, library_recent: { uid, items: { [title.id]: item } } }), at);
    return 'added';
}

/** The titles a profile has saved: not the removed ones, and not those only watched (temp). */
function savedItems(raw, profileId) {
    const { library, library_recent: recent } = mergeLibrary(readLibrary(raw, profileId), null);
    return [library, recent].flatMap((b) => (b ? Object.values(b.items) : [])).filter((item) => !item.removed && !item.temp);
}

module.exports = { mergeLibrary, readLibrary, writeLibrary, saveItem, savedItems };
