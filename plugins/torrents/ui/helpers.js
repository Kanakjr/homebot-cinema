// Copyright (C) 2017-2026 HomeBot Cinema
// Pure UI helpers for formatting upload dates, grouping releases into quality tiers, and filtering chart cards.

const formatUploadDate = (raw, nowMs = Date.now()) => {
    if (!raw) return null;
    const s = String(raw).trim();
    if (!s) return null;
    if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
        const ts = Date.parse(s);
        if (Number.isFinite(ts)) {
            const diffHours = Math.round((nowMs - ts) / 3600000);
            if (diffHours < 1) return 'just now';
            if (diffHours < 24) return `${diffHours}h ago`;
            const days = Math.round(diffHours / 24);
            if (days === 1) return '1d ago';
            if (days < 14) return `${days}d ago`;
            try {
                return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: days > 300 ? 'numeric' : undefined });
            } catch (_) {
                return s.slice(0, 10);
            }
        }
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
