// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "vault" (UI): pure helpers, tested in test/vault.spec.js.

const DEFAULT_PREFS = {
    view: 'grid',
    recursive: false,
    scope: 'all',
    sort: 'date',
    dir: 'desc',
    status: 'all',
    playable: 'all',
    ext: '',
    duration: 'all',
    resolution: 'all',
    autoNext: true,
};

const SORT_DEFAULT_DIR = {
    date: 'desc',
    added: 'desc',
    watched: 'desc',
    name: 'asc',
    size: 'desc',
    length: 'desc',
    random: 'desc',
};

/** 'Trips/2024' -> [{ name: 'Locked folder', path: '' }, { name: 'Trips', path: 'Trips' }, { name: '2024', path: 'Trips/2024' }] */
function crumbs(folder) {
    const parts = String(folder || '').split('/').filter(Boolean);
    return [{ name: 'Locked folder', path: '' }, ...parts.map((name, i) => ({ name, path: parts.slice(0, i + 1).join('/') }))];
}

/** 75000 -> '1:15', 3725000 -> '1:02:05', null -> '' */
function duration(ms) {
    if (!Number.isFinite(ms) || ms <= 0) return '';
    const s = Math.round(ms / 1000);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = String(s % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

/** Human summary duration for library totals: 5040000 -> '1h 24m', 180000 -> '3m', 0 -> '' */
function formatTotalDuration(ms) {
    if (!Number.isFinite(ms) || ms <= 0) return '';
    const mins = Math.round(ms / 60000);
    if (mins < 1) return '< 1m';
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return h ? (m ? `${h}h ${m}m` : `${h}h`) : `${m}m`;
}

/** 3840x2160 -> '4K', 1920x1080 -> '1080p', 1280x720 -> '720p', null -> '' */
function formatResolution(width, height) {
    const h = Number(height) || 0;
    const w = Number(width) || 0;
    if (h >= 2000 || w >= 3800) return '4K';
    if (h >= 1350) return '1440p';
    if (h >= 1000) return '1080p';
    if (h >= 700) return '720p';
    if (h > 0) return `${h}p`;
    return '';
}

/** The file id and grant of a Locked folder stream URL, or null for any other stream. */
function parseVaultStream(url) {
    if (typeof url !== 'string' || !url) return null;
    let u;
    try {
        u = new URL(url, 'http://localhost');
    } catch (_) {
        return null;
    }
    const m = /^\/api\/vault\/stream\/(\d+)$/.exec(u.pathname);
    const g = u.searchParams.get('g');
    return m && g ? { id: Number(m[1]), g } : null;
}

/** Resume only a real position: past the first 30 s and before the last 5%. */
function shouldResume(positionMs, durationMs) {
    if (!Number.isFinite(positionMs) || positionMs < 30000) return false;
    return !Number.isFinite(durationMs) || durationMs <= 0 || positionMs < durationMs * 0.95;
}

/** 'watched' | 'in_progress' | 'unwatched' */
function fileStatus(file) {
    if (!file) return 'unwatched';
    if (file.watched) return 'watched';
    if (shouldResume(file.positionMs, file.durationMs)) return 'in_progress';
    return 'unwatched';
}

function progressPercent(file) {
    if (!file || !file.positionMs || !file.durationMs) return 0;
    return Math.min(100, Math.max(0, Math.round((file.positionMs / file.durationMs) * 100)));
}

/** Number pad: a digit appends, 'back' deletes one, 'clear' empties (max 64 characters). */
function padInput(value, key) {
    const v = String(value || '');
    if (key === 'back') return v.slice(0, -1);
    if (key === 'clear') return '';
    if (/^\d$/.test(key) && v.length < 64) return v + key;
    return v;
}

/** Message for an unlock/setup error from the server. */
function passcodeError(e) {
    const data = (e && e.data) || {};
    switch (e && e.message) {
        case 'bad_passcode': return `Wrong passcode. ${data.remaining} ${data.remaining === 1 ? 'try' : 'tries'} left before a 15-minute lock.`;
        case 'locked': return `Too many wrong passcodes. Try again in ${Math.max(1, Math.ceil((data.retryAfterSec || 60) / 60))} min.`;
        case 'passcode_too_short': return 'Use at least 6 characters.';
        case 'passcode_too_long': return 'Use at most 64 characters.';
        case 'passcode_spaces': return 'The passcode cannot start or end with a space.';
        case 'admin_only': return 'Only the admin on the main profile can open the Locked folder.';
        default: return (e && e.message) || 'Something went wrong.';
    }
}

/** A browser plays mp4/m4v/webm itself; the Mac app (mpv) plays everything. */
function canPlayHere({ webPlayable, desktop }) {
    return !!(desktop || webPlayable);
}

function formatDate(ms) {
    if (!Number.isFinite(ms)) return '';
    return new Date(ms).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

function formatBitrate(bps) {
    const n = Number(bps) || 0;
    if (!n) return '';
    if (n >= 1e6) return `${(n / 1e6).toFixed(1)} Mbps`;
    return `${Math.round(n / 1e3)} kbps`;
}

function shuffleList(items, firstId = null, rand = Math.random) {
    const arr = Array.isArray(items) ? [...items] : [];
    let lead = null;
    if (firstId !== null && firstId !== undefined) {
        const idx = arr.findIndex((x) => x && x.id === firstId);
        if (idx >= 0) lead = arr.splice(idx, 1)[0];
    }
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return lead ? [lead, ...arr] : arr;
}

function buildQueueItems(files, { desktop }) {
    return (Array.isArray(files) ? files : []).filter((f) => f && canPlayHere({ webPlayable: f.webPlayable, desktop }));
}

function countActiveFilters(prefs) {
    if (!prefs) return 0;
    return [
        prefs.status && prefs.status !== 'all',
        prefs.playable && prefs.playable !== 'all',
        !!prefs.ext,
        prefs.duration && prefs.duration !== 'all',
        prefs.resolution && prefs.resolution !== 'all',
    ].filter(Boolean).length;
}

function buildBrowseParams(folder, q, prefs, limit) {
    const p = new URLSearchParams();
    if (folder) p.set('folder', folder);
    if (prefs.recursive) p.set('recursive', '1');
    if (q) {
        p.set('q', q);
        p.set('scope', prefs.scope || 'all');
    }
    p.set('sort', prefs.sort || 'date');
    if (prefs.dir) p.set('dir', prefs.dir);
    if (prefs.status && prefs.status !== 'all') p.set('status', prefs.status);
    if (prefs.playable && prefs.playable !== 'all') p.set('playable', prefs.playable);
    if (prefs.ext) p.set('ext', prefs.ext);
    if (prefs.duration && prefs.duration !== 'all') p.set('duration', prefs.duration);
    if (prefs.resolution && prefs.resolution !== 'all') p.set('resolution', prefs.resolution);
    if (limit) p.set('limit', String(limit));
    return p;
}

module.exports = {
    DEFAULT_PREFS,
    SORT_DEFAULT_DIR,
    crumbs,
    duration,
    formatTotalDuration,
    formatResolution,
    parseVaultStream,
    shouldResume,
    fileStatus,
    progressPercent,
    padInput,
    passcodeError,
    canPlayHere,
    formatDate,
    formatBitrate,
    shuffleList,
    buildQueueItems,
    countActiveFilters,
    buildBrowseParams,
};
