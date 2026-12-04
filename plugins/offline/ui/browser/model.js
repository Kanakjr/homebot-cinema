// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "offline", in a web browser: the download list as data (no storage, no network), tested in test/browser.spec.js.
// The same entries and states as the Mac app (desktop/src-tauri/src/offline.rs), so the buttons work unchanged:
//   items: { id, state, bytes, size, error, note, fileId, videoId, ... } with id 'lf_<file id>' (a library file) or
//   'wv_<video id>' (a title the server is getting first; it turns into its library file once that is in the library).
//   state: waiting | queued | downloading | paused | signin | failed | done

const GONE_AFTER_MS = 10 * 60 * 1000;
const VIDEO_ID = /^tt\d{1,10}(:\d{1,4}:\d{1,5})?$/;
const LANG = /^[a-z]{2,3}$/;

const has = (v) => v !== null && v !== undefined;
const text = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const int = (v) => (Number.isInteger(v) && v >= 0 ? v : null);

const fileItemId = (fileId) => `lf_${fileId}`;
const waitingItemId = (videoId) => `wv_${String(videoId).replace(/:/g, '_')}`;

/** Subtitle choice from an entry: the languages to save, and the one turned on ('off' keeps them off). */
function subPrefs(e) {
    const langs = (Array.isArray(e.subLangs) ? e.subLangs : []).map((l) => String(l).toLowerCase()).filter((l) => LANG.test(l)).slice(0, 4);
    const pick = typeof e.subPick === 'string' && (e.subPick === 'off' || LANG.test(e.subPick)) ? e.subPick : null;
    return { subLangs: [...new Set(langs)], subPick: pick };
}

/** A list item from what a button sends: a library file ({ fileId, ... }) or a title the server gets first
 *  ({ server: true, videoId, ... }). null when it can't be used. */
function itemFromEntry(e, now = Date.now()) {
    if (!e || typeof e !== 'object') return null;
    const common = {
        title: text(e.title, 200) || 'Untitled',
        type: e.type === 'series' ? 'series' : 'movie',
        year: int(e.year),
        imdbId: typeof e.imdbId === 'string' && /^tt\d+$/.test(e.imdbId) ? e.imdbId : null,
        poster: typeof e.poster === 'string' && /^https?:\/\//i.test(e.poster) ? e.poster.slice(0, 2048) : null,
        videoId: typeof e.videoId === 'string' && VIDEO_ID.test(e.videoId) ? e.videoId : null,
        ...subPrefs(e),
        bytes: 0,
        error: null,
        addedAt: now,
    };
    if (e.server) {
        if (!common.videoId) return null;
        const [, s, ep] = common.videoId.split(':');
        return {
            ...common, id: waitingItemId(common.videoId), fileId: 0, state: 'waiting', note: 'Asking the server…',
            size: int(e.size) || 0, season: has(s) ? Number(s) : null, episode: has(ep) ? Number(ep) : null, missingSince: null,
        };
    }
    const fileId = int(e.fileId);
    if (!fileId) return null;
    const out = {
        ...common, id: fileItemId(fileId), fileId, state: 'queued', note: null, size: int(e.size) || 0,
        name: text(e.name, 300), libraryId: int(e.libraryId), season: int(e.season), episode: int(e.episode),
        resolution: text(e.resolution, 20), codec: text(e.codec, 20),
    };
    if (!out.videoId && out.imdbId) out.videoId = out.type === 'movie' ? out.imdbId : (has(out.season) && has(out.episode) ? `${out.imdbId}:${out.season}:${out.episode}` : null);
    return out;
}

/** Add items to a list (a Map id -> item). A library file takes the place of the same video waiting for the server
 *  (keeping when it was added, its poster and subtitle choice). An item already there is asked again only when it
 *  stopped (that retries it). Returns the ids that need work. */
function addItems(list, entries, now = Date.now()) {
    const changed = [];
    for (const e of entries || []) {
        const it = itemFromEntry(e, now);
        if (!it) continue;
        const twin = it.fileId && it.videoId ? list.get(waitingItemId(it.videoId)) : null;
        const old = list.get(it.id);
        if (old) {
            if (twin) list.delete(twin.id);
            if (['failed', 'paused', 'signin'].includes(old.state)) {
                list.set(it.id, { ...old, state: old.fileId ? 'queued' : 'waiting', error: null, note: old.fileId ? null : 'Asking the server…', missingSince: null });
                changed.push(it.id);
            }
            continue;
        }
        if (twin) {
            list.delete(twin.id);
            it.addedAt = twin.addedAt;
            it.poster = it.poster || twin.poster;
            if (!it.subLangs.length) it.subLangs = twin.subLangs;
            if (!it.subPick) it.subPick = twin.subPick;
        }
        list.set(it.id, it);
        changed.push(it.id);
    }
    return changed;
}

/** The server's answer about waiting titles (GET /api/offline/videos) applied to the list. Returns the ids that changed. */
function applyPoll(list, videos, now = Date.now()) {
    const changed = [];
    for (const it of [...list.values()]) {
        if (it.state !== 'waiting' || it.fileId || !it.videoId) continue;
        const st = (videos && videos[it.videoId]) || {};
        const state = st.state || 'none';
        if (state === 'library' && st.entry && st.entry.fileId) {
            const ids = addItems(list, [{ ...st.entry, videoId: it.videoId, subLangs: it.subLangs, subPick: it.subPick, poster: st.entry.poster || it.poster }], now);
            if (list.has(it.id)) { // the entry could not be used
                list.set(it.id, { ...it, state: 'failed', note: null, error: 'The server\'s answer could not be used' });
                changed.push(it.id);
            } else {
                changed.push(it.id, ...ids);
            }
            continue;
        }
        const next = { ...it };
        if (state === 'server') {
            next.missingSince = null;
            const p = Math.max(0, Math.min(1, Number(st.progress) || 0));
            next.note = st.status === 'paused' ? 'On the server · paused there'
                : st.status === 'importing' ? 'On the server · adding it to the library' : `On the server · ${Math.floor(p * 100)}%`;
            if (int(st.size)) next.size = st.size;
        } else if (state === 'searching') {
            next.missingSince = null;
            next.note = 'The server is looking for a release';
        } else if (state === 'failed') {
            next.state = 'failed';
            next.note = null;
            next.error = text(st.error, 300) || 'The server could not get this';
        } else {
            next.note = 'Waiting for the server';
            next.missingSince = it.missingSince || now;
            if (now - next.missingSince > GONE_AFTER_MS) {
                next.state = 'failed';
                next.note = null;
                next.missingSince = null;
                next.error = 'The server no longer has this: download it again from the title\'s page';
            }
        }
        if (JSON.stringify(next) !== JSON.stringify(it)) { list.set(it.id, next); changed.push(it.id); }
    }
    return changed;
}

/** What buttons get on every change (the same shape as the Mac app's). */
function summaryOf(list) {
    return {
        items: [...list.values()].map((i) => ({
            id: i.id, state: i.state, bytes: i.bytes || 0, size: i.size || 0, error: i.error || null, fileId: i.fileId || 0, videoId: i.videoId || null, note: i.note || null,
        })),
    };
}

/** The next item to work on: the oldest one queued or downloading. */
function nextItem(list) {
    return [...list.values()].filter((i) => i.state === 'queued' || i.state === 'downloading').sort((a, b) => a.addedAt - b.addedAt)[0] || null;
}

/** "HEVC 10-bit", "H.264", ... from a MIME type with codecs (for "this browser can't play ..."). */
function codecName(mime) {
    const c = String(mime || '');
    if (/hvc1\.2|hev1\.2/.test(c)) return 'HEVC 10-bit';
    if (/hvc1|hev1/.test(c)) return 'HEVC';
    if (/avc1/.test(c)) return 'H.264';
    if (/av01/.test(c)) return 'AV1';
    if (/vp09/.test(c)) return 'VP9';
    return 'this video format';
}

/** Why a copy can't be kept here, from the space left (null: it fits). Leaves 300 MB spare. */
function spaceProblem(estimate, needed) {
    if (!estimate || !Number.isFinite(estimate.quota)) return null;
    const free = estimate.quota - (estimate.usage || 0);
    if (needed + 300 * 1024 * 1024 <= free) return null;
    return { free: Math.max(0, free), needed };
}

/** "S01E02" for an episode, else ''. */
function epTag(i) {
    return has(i.season) && has(i.episode) ? `S${String(i.season).padStart(2, '0')}E${String(i.episode).padStart(2, '0')}` : '';
}

module.exports = {
    GONE_AFTER_MS, fileItemId, waitingItemId, itemFromEntry, addItems, applyPoll, summaryOf, nextItem, codecName, spaceProblem, epTag,
};
