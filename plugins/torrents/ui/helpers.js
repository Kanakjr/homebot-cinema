// Copyright (C) 2017-2026 HomeBot Cinema
// Pure UI helpers for formatting upload dates, grouping releases into quality tiers, and filtering chart cards.

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const parseUploadTimestamp = (raw, nowMs) => {
    const s = String(raw || '').trim();
    if (!s) return null;
    if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
        const ts = Date.parse(s);
        return Number.isFinite(ts) ? ts : null;
    }
    // Chart-scraped strings like "8pm Dec. 23rd" or "Nov. 28th '26"
    const cleaned = s
        .replace(/^\d{1,2}(:\d{2})?\s*(am|pm)\s+/i, '')
        .replace(/\./g, '')
        .replace(/(\d)(st|nd|rd|th)\b/gi, '$1')
        .trim();
    const m = /^([A-Za-z]{3,9})\s+(\d{1,2})(?:[,\s]+(?:'(\d{2})|(\d{4})))?$/.exec(cleaned);
    if (!m) return null;
    const nowDate = new Date(nowMs);
    const hasYear = Boolean(m[3] || m[4]);
    const year = m[4] ? Number(m[4]) : (m[3] ? 2000 + Number(m[3]) : nowDate.getUTCFullYear());
    let ts = Date.parse(`${m[1]} ${m[2]}, ${year} UTC`);
    if (!Number.isFinite(ts)) return null;
    // If no year was included and the date is more than 2 days ahead, it belongs to the previous year.
    if (!hasYear && ts - nowMs > 2 * 86400000) {
        ts = Date.parse(`${m[1]} ${m[2]}, ${year - 1} UTC`);
    }
    return Number.isFinite(ts) ? ts : null;
};

const formatUploadDate = (raw, nowMs = Date.now()) => {
    if (!raw) return null;
    const s = String(raw).trim();
    if (!s) return null;
    const ts = parseUploadTimestamp(s, nowMs);
    if (ts !== null) {
        const d = new Date(ts);
        const nowYear = new Date(nowMs).getUTCFullYear();
        const year = d.getUTCFullYear();
        const dateLabel = `${SHORT_MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}${year !== nowYear ? `, ${year}` : ''}`;
        const diffMs = Math.max(0, nowMs - ts);
        const diffHours = Math.floor(diffMs / 3600000);
        if (diffHours < 1) return 'just now';
        if (diffHours < 24) return `${diffHours}h ago`;
        const days = Math.floor(diffMs / 86400000);
        if (days < 365) return `${dateLabel} (${days}d ago)`;
        const years = Math.floor(days / 365);
        return `${dateLabel} (${years}y ago)`;
    }
    return s.replace(/^\d{1,2}(:\d{2})?\s*(am|pm)\s+/i, '').replace(/\./g, '').trim();
};

const groupReleasesByTier = (releases = []) => {
    const tiers = [
        { id: 'packs', label: 'Season Packs & Collections', items: [] },
        { id: '4k', label: '4K / UHD / HDR', items: [] },
        { id: '1080p', label: '1080p', items: [] },
        { id: '720p', label: '720p', items: [] },
        { id: 'cam', label: 'CAM / Telesync', items: [] },
        { id: 'other', label: 'Other', items: [] },
    ];
    const map = Object.fromEntries(tiers.map((t) => [t.id, t]));
    for (const r of releases) {
        const p = (r && r.parsed) || {};
        if (p.isCam) map.cam.items.push(r);
        else if (p.isPack) map.packs.items.push(r);
        else if (p.resolution === '4K') map['4k'].items.push(r);
        else if (p.resolution === '1080p') map['1080p'].items.push(r);
        else if (p.resolution === '720p') map['720p'].items.push(r);
        else map.other.items.push(r);
    }
    return tiers.filter((t) => t.items.length > 0);
};

const extractLanguages = (items = [], max = 6) => {
    const counts = new Map();
    for (const g of items) {
        for (const l of (g.languages || [])) {
            counts.set(l, (counts.get(l) || 0) + 1);
        }
    }
    return [...counts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, max)
        .map(([lang]) => lang);
};

const filterChartItems = (items = [], { hideCam = false, resolution = '', packsOnly = false, language = '' } = {}) => items.filter((g) => {
    const rels = Array.isArray(g.releases) && g.releases.length ? g.releases : (g.topRelease ? [g.topRelease] : []);
    if (hideCam && rels.length && rels.every((r) => r && r.parsed && r.parsed.isCam)) return false;
    if (packsOnly && !g.hasPack) return false;
    if (resolution && !(Array.isArray(g.resolutions) && g.resolutions.includes(resolution))) return false;
    if (language && !(Array.isArray(g.languages) && g.languages.includes(language))) return false;
    return true;
});

const bestResolutionOf = (g) => {
    const order = ['4K', '1080p', '720p', '480p'];
    const set = new Set(g && Array.isArray(g.resolutions) ? g.resolutions : []);
    return order.find((r) => set.has(r)) || null;
};

const pickBestRelease = (releases = []) => {
    if (!releases.length) return null;
    const marked = releases.find((r) => r && r.qualityMatch && r.qualityMatch.best);
    if (marked) return marked;
    const nonCam = releases.filter((r) => !(r && r.parsed && r.parsed.isCam));
    const pool = nonCam.length ? nonCam : releases;
    return [...pool].sort((a, b) => (b.seeders || 0) - (a.seeders || 0))[0] || null;
};

module.exports = { formatUploadDate, groupReleasesByTier, extractLanguages, filterChartItems, bestResolutionOf, pickBestRelease };
