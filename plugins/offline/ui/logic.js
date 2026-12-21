// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "offline": pure helpers (no React), tested in test/offline.spec.js.

/** The Mac app's download API (desktop/src-tauri/src/shell_shim.js), or null in a browser or an older app build. */
function desktopOffline(win) {
    const w = win || (typeof window !== 'undefined' ? window : null);
    const api = w && w.cinemaDesktop && w.cinemaDesktop.offline;
    return api && api.version >= 1 && typeof api.add === 'function' ? api : null;
}

const has = (v) => v !== null && v !== undefined;

/** Words for where downloads go: the Mac app, or a web browser's own storage (ui/browser/). */
const MAC = {
    kind: 'mac', to: 'to this Mac', here: 'this Mac', on: 'On Mac ✓', onHere: 'On this Mac', titleDone: 'On this Mac ✓', onShort: 'on Mac',
    count: 'on this Mac', dl: 'Download to Mac', keepOpen: 'the app',
};
const BROWSER = {
    kind: 'browser', to: 'to this browser', here: 'this browser', on: 'Downloaded ✓', onHere: 'Downloaded here', titleDone: 'Downloaded ✓', onShort: 'downloaded',
    count: 'downloaded', dl: 'Download', keepOpen: 'a Cinema tab',
};
const IPAD = {
    kind: 'ipados', to: 'to this iPad', here: 'this iPad', on: 'On iPad ✓', onHere: 'On this iPad', titleDone: 'On this iPad ✓', onShort: 'on iPad',
    count: 'on this iPad', dl: 'Download to iPad', keepOpen: 'the app',
};
const wordsFor = (api) => {
    if (api && api.kind === 'browser') return BROWSER;
    if (api && api.kind === 'ipados') return IPAD;
    if (typeof window !== 'undefined' && window.cinemaNative && window.cinemaNative.platform === 'ipados') return IPAD;
    return MAC;
};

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
function fileLabel(st, w = MAC) {
    if (!st) return 'Download';
    switch (st.state) {
        case 'done': return w.on;
        case 'downloading': return `${percent(st)}%`;
        case 'queued': return 'Queued';
        case 'paused': return 'Paused';
        case 'signin': return 'Resume';
        default: return 'Retry';
    }
}

function fileTitle(st, size, formatBytes, w = MAC) {
    if (!st) return `Download ${w.to} (${formatBytes(size)}) to watch without a connection`;
    if (st.state === 'done') return `${w.onHere}: open your downloads`;
    if (st.state === 'downloading' || st.state === 'queued') return `${st.note ? `${st.note}. ` : ''}Downloading ${w.to}. Click to cancel`;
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
function titleLabel(item, season, sum, formatBytes, w = MAC) {
    const series = item.type === 'series';
    if (sum.total && sum.done === sum.total) return series ? `Season ${season} ${w.onShort} ✓` : w.titleDone;
    if (sum.active) {
        if (!series) return `Downloading ${sum.size ? Math.floor((sum.bytes / sum.size) * 100) : 0}%`;
        return `Downloading ${sum.done}/${sum.total}`;
    }
    const what = series ? `Download season ${season}` : w.dl;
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

// ---- any title page (slot metaDownloadActions): the server gets what it does not hold yet ---------------------------

/** The app's API when it can also wait for the server and save subtitles (app 0.3.0 and later), else null. */
function desktopOfflineV2(win) {
    const api = desktopOffline(win);
    return api && api.version >= 2 ? api : null;
}

/** Subtitles saved with downloads, from the profile's subtitle language (null: subtitles are off in the player):
 *  that language and English are saved; that language is turned on when playing ("off" keeps them off). */
function subtitlePrefs(lang) {
    const l = typeof lang === 'string' && /^[a-z]{2,3}$/i.test(lang.trim()) ? lang.trim().toLowerCase() : null;
    return { subLangs: [...new Set([l, 'eng'].filter(Boolean))], subPick: l || 'off' };
}

/** { '<video id>': state } from the app's states (a library file the app knows the title of, or a waiting title). */
function byVideo(states) {
    const out = {};
    Object.values(states || {}).forEach((s) => {
        if (s && s.videoId && (!out[s.videoId] || out[s.videoId].state !== 'done')) out[s.videoId] = s;
    });
    return out;
}

const epTag = (s, e) => `S${String(s).padStart(2, '0')}E${String(e).padStart(2, '0')}`;
const releasedAt = (v) => (v.released instanceof Date ? v.released.getTime() : Date.parse(v.released));

/** Episodes of a show that have aired (or have no date), as { id, season, episode }; one season, or all. */
function airedEpisodes(meta, season, now = Date.now()) {
    const seen = new Map();
    ((meta && meta.videos) || []).forEach((v) => {
        const s = v.season;
        const e = v.number ?? v.episode;
        if (!Number.isInteger(s) || !Number.isInteger(e)) return;
        if (season !== null && season !== undefined && s !== season) return;
        const t = releasedAt(v);
        if (Number.isFinite(t) && t > now) return;
        const id = `${meta.id}:${s}:${e}`;
        if (!seen.has(id)) seen.set(id, { id, season: s, episode: e });
    });
    return [...seen.values()].sort((a, b) => (a.season - b.season) || (a.episode - b.episode));
}

const MAX_VIDEOS = 60; // what the server takes in one request

/** What a title page offers: the movie; or the episode open and its season (every season when none is open). */
function metaChoices(meta, video, now = Date.now()) {
    if (!meta || !/^tt\d+$/.test(meta.id || '')) return [];
    if (meta.type === 'movie') return [{ key: 'movie', label: 'This movie', videos: [{ id: meta.id, season: null, episode: null }] }];
    if (meta.type !== 'series') return [];
    const out = [];
    const ep = video ? (video.number ?? video.episode) : null;
    if (video && Number.isInteger(video.season) && Number.isInteger(ep)) {
        out.push({ key: 'episode', label: `This episode · ${epTag(video.season, ep)}`, videos: [{ id: `${meta.id}:${video.season}:${ep}`, season: video.season, episode: ep }] });
    }
    const seasons = [...new Set(airedEpisodes(meta, null, now).map((v) => v.season))].filter((s) => s > 0);
    const shown = video && video.season > 0 ? seasons.filter((s) => s === video.season) : seasons;
    shown.forEach((s) => {
        const vids = airedEpisodes(meta, s, now).slice(0, MAX_VIDEOS);
        out.push({ key: `season-${s}`, label: `Season ${s} · ${vids.length} episode${vids.length === 1 ? '' : 's'}`, videos: vids });
    });
    return out;
}

/** Counts for a set of videos on this Mac. */
function videoSummary(videos, byVid) {
    const sum = { total: videos.length, done: 0, active: 0, waiting: 0, stopped: 0, missing: 0, bytes: 0, size: 0, first: null };
    videos.forEach((v) => {
        const st = byVid[v.id];
        if (!st) { sum.missing += 1; return; }
        sum.first = sum.first || st;
        if (st.state === 'done') sum.done += 1;
        else if (st.state === 'waiting') sum.waiting += 1;
        else if (st.state === 'downloading' || st.state === 'queued') { sum.active += 1; sum.bytes += st.bytes || 0; sum.size += st.size || 0; }
        else sum.stopped += 1;
    });
    return sum;
}

/** One line on where a set of videos is ('' when none is on this Mac or on its way). */
function choiceStatus(sum, w = MAC) {
    if (sum.total && sum.done === sum.total) return w.titleDone;
    if (sum.total === 1 && sum.first) {
        const st = sum.first;
        if (st.state === 'waiting') return st.note || 'Waiting for the server';
        if (st.state === 'downloading' || st.state === 'queued') return st.note && !st.bytes ? st.note : `Downloading ${w.to} · ${percent(st)}%`;
        return st.error || 'Stopped';
    }
    const parts = [];
    if (sum.done) parts.push(`${sum.done} ${w.count}`);
    if (sum.active) parts.push(`${sum.active} downloading`);
    if (sum.waiting) parts.push(`${sum.waiting} waiting for the server`);
    if (sum.stopped) parts.push(`${sum.stopped} stopped`);
    return parts.join(' · ');
}

/** Short text for the title page's button about one video (the movie, or the episode open). */
function videoLabel(sum, w = MAC) {
    if (!sum.first) return `⬇ ${w.dl}`;
    if (sum.done === sum.total) return w.on;
    const st = sum.first;
    if (st.state === 'waiting') return 'Server first…';
    if (st.state === 'downloading' || st.state === 'queued') return `Downloading ${percent(st)}%`;
    return 'Retry download';
}

/** Videos to ask for: not on this Mac and not on their way (stopped ones are asked again, which retries them). */
function videosToRequest(videos, byVid) {
    return videos.filter((v) => {
        const st = byVid[v.id];
        return !st || !['done', 'downloading', 'queued', 'waiting'].includes(st.state);
    });
}

/** The body of POST /api/offline/fetch. */
function fetchBody(meta, videos, qualityProfileId) {
    const year = parseInt(meta.year || meta.releaseInfo, 10);
    const b = { type: meta.type === 'series' ? 'series' : 'movie', imdbId: meta.id, title: meta.name || meta.id };
    if (meta.poster) b.poster = meta.poster;
    if (Number.isInteger(year)) b.year = year;
    if (b.type === 'series') b.episodes = videos.map((v) => [v.season, v.episode]);
    if (Number.isInteger(qualityProfileId)) b.profileId = qualityProfileId;
    return b;
}

/** Entries for the app from the server's answer: a library file downloads now; anything else waits under its video id
 *  until the server has it in the library. */
function entriesFromFetch(meta, videos, answer, prefs) {
    const states = (answer && answer.videos) || {};
    const year = parseInt(meta.year || meta.releaseInfo, 10);
    return videos.map((v) => {
        const st = states[v.id] || {};
        if (st.state === 'library' && st.entry && st.entry.fileId) return { ...st.entry, videoId: v.id, ...prefs };
        const e = { server: true, videoId: v.id, title: meta.name || meta.id, type: meta.type === 'series' ? 'series' : 'movie', ...prefs };
        if (Number.isInteger(year)) e.year = year;
        if (meta.poster) e.poster = meta.poster;
        if (st.size) e.size = st.size;
        return e;
    });
}

// ---- each episode in a show's list (slots videoRowActions, videoMenuItems) ------------------------------------------

/** The episode a row of the list shows, as { id, season, episode }; null when it can't be downloaded (not a show with an
 *  IMDb id, a special, or not aired yet). */
function episodeOf(meta, video, now = Date.now()) {
    if (!meta || meta.type !== 'series' || !/^tt\d+$/.test(meta.id || '') || !video) return null;
    const ep = video.number ?? video.episode;
    if (!Number.isInteger(video.season) || video.season < 1 || !Number.isInteger(ep)) return null;
    const t = releasedAt(video);
    if (Number.isFinite(t) && t > now) return null;
    return { id: `${meta.id}:${video.season}:${ep}`, season: video.season, episode: ep };
}

/** What one episode's button and menu show, from its download state. kind: none | waiting | active | done | stopped;
 *  click: what a click on the button does (get: ask for it, open: show the downloads). */
function episodeView(st, w = MAC) {
    if (!st) return { kind: 'none', click: 'get', title: `Download ${w.to} to watch without a connection`, menu: `Download ${w.to}` };
    if (st.state === 'done') return { kind: 'done', click: 'open', title: `${w.titleDone} · click to see your downloads`, menu: `${w.onHere} ✓ · Show downloads` };
    if (st.state === 'waiting') {
        const note = (st.note || 'Waiting for the server').replace(/[.…\s]+$/, '');
        return { kind: 'waiting', click: 'open', title: `${note}, then it downloads ${w.to} by itself`, menu: `${note} · Show downloads`, cancel: true };
    }
    if (st.state === 'downloading' || st.state === 'queued') {
        const p = percent(st);
        const note = st.note && !st.bytes ? st.note : `Downloading ${w.to} · ${p}%`;
        return { kind: 'active', click: 'open', progress: st.size ? Math.min(1, st.bytes / st.size) : 0, title: note, menu: `${note} · Show downloads`, cancel: true };
    }
    return { kind: 'stopped', click: 'get', title: `${st.error || 'Stopped'} · click to try again`, menu: 'Retry download', cancel: true };
}

/** What the page says after asking. */
function fetchNote(entries, w = MAC) {
    const now = entries.filter((e) => !e.server).length;
    const later = entries.length - now;
    if (!later) return now === 1 ? `Downloading ${w.to}` : `Downloading ${now} ${w.to}`;
    const what = later === 1 ? 'The server gets it first' : `The server gets ${later} first`;
    return `${now ? `${now} downloading now. ` : ''}${what}, then ${later === 1 ? 'it downloads' : 'they download'} ${w.to} by ${later === 1 ? 'itself' : 'themselves'} (keep ${w.keepOpen} open).`;
}

module.exports = {
    MAC, BROWSER, IPAD, wordsFor, desktopOffline, entryFor, titleEntries, idOf, fileLabel, fileTitle, summarize, titleLabel, toRequest, activeCount,
    desktopOfflineV2, subtitlePrefs, byVideo, airedEpisodes, metaChoices, videoSummary, choiceStatus, videoLabel, videosToRequest,
    fetchBody, entriesFromFetch, fetchNote, MAX_VIDEOS, episodeOf, episodeView,
};
