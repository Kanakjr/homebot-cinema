// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "offline": pure helpers (no React), tested in test/offline.spec.js.

/** The Mac app's download API (desktop/src-tauri/src/shell_shim.js), or null in a browser or an older app build. */
function desktopOffline(win) {
    const w = win || (typeof window !== 'undefined' ? window : null);
    const api = w && w.cinemaDesktop && w.cinemaDesktop.offline;
    return api && api.version >= 1 && typeof api.add === 'function' ? api : null;
}

const has = (v) => v !== null && v !== undefined;

/** What the app needs to download one library file: ids and display text only (it builds the address itself). */
function entryFor(item, file) {
    const e = {
        fileId: file.id,
        size: file.size,
        name: file.name,
        title: item.title,
        type: item.type === 'series' ? 'series' : 'movie',
        libraryId: item.id,
    };
    if (has(item.year)) e.year = item.year;
    if (item.matched && item.imdbId) e.imdbId = item.imdbId;
    if (item.poster) e.poster = item.poster;
    if (has(file.season)) e.season = file.season;
    if (has(file.episode)) e.episode = file.episode;
    if (file.resolution) e.resolution = file.resolution;
    if (file.codec) e.codec = file.codec;
    return e;
}

/** The files a title's main button downloads: the movie's first file (the one Play uses), or one file per episode
 *  of the season shown (the library can hold two copies of an episode: the first, like the episode's Play). */
function titleEntries(item, season) {
    if (!item) return [];
    if (item.type !== 'series') return item.files && item.files[0] ? [entryFor(item, item.files[0])] : [];
    const s = (item.seasons || []).find((x) => x.season === season);
    if (!s) return [];
    return s.episodes.map((ep) => ep.files && ep.files[0]).filter(Boolean).map((f) => entryFor(item, f));
}

const idOf = (fileId) => `lf_${fileId}`;
const percent = (st) => (st && st.size ? Math.floor((st.bytes / st.size) * 100) : 0);

/** Button text for one file, from its download state ({ state, bytes, size } or undefined). */
function fileLabel(st) {
    if (!st) return 'Download';
    switch (st.state) {
        case 'done': return 'On Mac ✓';
        case 'downloading': return `${percent(st)}%`;
        case 'queued': return 'Queued';
        case 'paused': return 'Paused';
        case 'signin': return 'Resume';
        default: return 'Retry';
    }
}

function fileTitle(st, size, formatBytes) {
    if (!st) return `Download to this Mac (${formatBytes(size)}) to watch without a connection`;
    if (st.state === 'done') return 'On this Mac: open your downloads';
    if (st.state === 'downloading' || st.state === 'queued') return 'Downloading to this Mac. Click to cancel';
    return st.error || 'Download stopped. Click to try again';
}

/** Totals for a set of entries: how many are done, running, stopped, and the bytes still to fetch. */
function summarize(entries, states) {
    const out = { total: entries.length, done: 0, active: 0, stopped: 0, missing: 0, remaining: 0, bytes: 0, size: 0 };
    entries.forEach((e) => {
        const st = states[idOf(e.fileId)];
        out.size += e.size || 0;
        if (!st) { out.missing += 1; out.remaining += e.size || 0; return; }
        out.bytes += st.state === 'done' ? (st.size || e.size || 0) : (st.bytes || 0);
        if (st.state === 'done') out.done += 1;
        else if (st.state === 'downloading' || st.state === 'queued') { out.active += 1; out.remaining += (st.size || 0) - (st.bytes || 0); }
        else { out.stopped += 1; out.remaining += (st.size || 0) - (st.bytes || 0); }
    });
    return out;
}

/** Text of a title's main button. */
function titleLabel(item, season, sum, formatBytes) {
    const series = item.type === 'series';
    if (sum.total && sum.done === sum.total) return series ? `Season ${season} on Mac ✓` : 'On this Mac ✓';
    if (sum.active) {
        if (!series) return `Downloading ${sum.size ? Math.floor((sum.bytes / sum.size) * 100) : 0}%`;
        return `Downloading ${sum.done}/${sum.total}`;
    }
    const what = series ? `Download season ${season}` : 'Download to Mac';
    return sum.remaining ? `⬇ ${what} · ${formatBytes(sum.remaining)}` : `⬇ ${what}`;
}

/** Entries still to ask for: not on the Mac and not already downloading (stopped ones are asked again to retry). */
function toRequest(entries, states) {
    return entries.filter((e) => {
        const st = states[idOf(e.fileId)];
        return !st || !['done', 'downloading', 'queued'].includes(st.state);
    });
}

/** Downloads still running or waiting (for the top-bar badge). */
function activeCount(states) {
    return Object.values(states).filter((s) => s && (s.state === 'downloading' || s.state === 'queued')).length;
}

module.exports = { desktopOffline, entryFor, titleEntries, idOf, fileLabel, fileTitle, summarize, titleLabel, toRequest, activeCount };
