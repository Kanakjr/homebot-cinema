'use strict';
// Groups raw indexer releases belonging to the same movie or TV series and ranks them by swarm activity.
// Pure functions, no I/O.

const { parseRelease, normKey } = require('./parser');

const INFOHASH_RE = /\b([a-f0-9]{40})\b/i;

function extractInfoHash(item) {
    if (item.infoHash && /^[a-f0-9]{40}$/i.test(item.infoHash)) return item.infoHash.toLowerCase();
    const m = String(item.magnetUrl || item.guid || '').match(/btih:([a-f0-9]{40})/i);
    if (m) return m[1].toLowerCase();
    const h = String(item.infoHash || '').match(INFOHASH_RE);
    return h ? h[1].toLowerCase() : null;
}

/** Normalizes a Prowlarr v1 search result object into a clean release record. */
function normalizeResult(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const categoryIds = Array.isArray(raw.categories)
        ? raw.categories.map((c) => (typeof c === 'object' ? c.id : c)).filter((n) => Number.isFinite(Number(n))).map(Number)
        : [];
    const parsed = parseRelease(raw.title || '', categoryIds);
    const seeders = Number.isFinite(Number(raw.seeders)) ? Math.max(0, Number(raw.seeders)) : 0;
    const leechers = Number.isFinite(Number(raw.leechers)) ? Math.max(0, Number(raw.leechers)) : 0;
    const grabs = Number.isFinite(Number(raw.grabs)) ? Math.max(0, Number(raw.grabs)) : 0;
    const size = Number.isFinite(Number(raw.size)) ? Math.max(0, Number(raw.size)) : 0;
    const magnetUrl = typeof raw.magnetUrl === 'string' && raw.magnetUrl.startsWith('magnet:') ? raw.magnetUrl : null;
    const downloadUrl = typeof raw.downloadUrl === 'string' && raw.downloadUrl.length > 0 ? raw.downloadUrl : null;
    const infoHash = extractInfoHash({ infoHash: raw.infoHash, magnetUrl, guid: raw.guid });
    const imdbId = raw.imdbId && Number(raw.imdbId) > 0
        ? `tt${String(raw.imdbId).padStart(7, '0')}`
        : (typeof raw.imdbId === 'string' && /^tt\d+$/i.test(raw.imdbId) ? raw.imdbId.toLowerCase() : null);
    const tmdbId = raw.tmdbId && Number(raw.tmdbId) > 0 ? Number(raw.tmdbId) : null;

    return {
        guid: String(raw.guid || infoHash || raw.title || '').slice(0, 500),
        title: String(raw.title || '').slice(0, 400),
        indexer: String(raw.indexer || 'Indexer').slice(0, 80),
        indexerId: Number.isFinite(Number(raw.indexerId)) ? Number(raw.indexerId) : null,
        size,
        sizeGB: size > 0 ? Math.round((size / 1e9) * 100) / 100 : null,
        seeders,
        leechers,
        grabs,
        publishDate: raw.publishDate || null,
        infoUrl: typeof raw.infoUrl === 'string' && /^https?:\/\//i.test(raw.infoUrl) ? raw.infoUrl : null,
        magnetUrl,
        downloadUrl,
        infoHash,
        imdbId,
        tmdbId,
        categories: categoryIds,
        parsed,
    };
}

/** Deduplicate identical torrents (same infoHash) keeping the entry with higher seeders and a magnet link. */
function dedupeReleases(releases) {
    const byHash = new Map();
    const noHash = [];
    for (const r of releases) {
        if (!r) continue;
        if (!r.infoHash) {
            noHash.push(r);
            continue;
        }
        const prev = byHash.get(r.infoHash);
        if (!prev) {
            byHash.set(r.infoHash, r);
            continue;
        }
        const preferNew = (r.seeders > prev.seeders)
            || (r.seeders === prev.seeders && !!r.magnetUrl && !prev.magnetUrl)
            || (r.seeders === prev.seeders && r.leechers > prev.leechers);
        if (preferNew) {
            byHash.set(r.infoHash, {
                ...r,
                imdbId: r.imdbId || prev.imdbId,
                tmdbId: r.tmdbId || prev.tmdbId,
                downloadUrl: r.downloadUrl || prev.downloadUrl,
                magnetUrl: r.magnetUrl || prev.magnetUrl,
            });
        } else {
            if (!prev.imdbId && r.imdbId) prev.imdbId = r.imdbId;
            if (!prev.tmdbId && r.tmdbId) prev.tmdbId = r.tmdbId;
            if (!prev.magnetUrl && r.magnetUrl) prev.magnetUrl = r.magnetUrl;
            if (!prev.downloadUrl && r.downloadUrl) prev.downloadUrl = r.downloadUrl;
        }
    }
    return [...byHash.values(), ...noHash];
}

function swarmScore(release) {
    // Seeders weigh heaviest; leechers reflect active current demand.
    return (release.seeders * 1.0) + (release.leechers * 0.45) + (Math.min(release.grabs, 5000) * 0.05);
}

/**
 * Group releases into distinct titles (movies or TV shows) and order groups by swarm momentum.
 */
function groupByTitle(releases, { minSeeders = 0, limit = 60 } = {}) {
    const clean = dedupeReleases(releases).filter((r) => r.seeders >= minSeeders && r.parsed.title);
    const groups = new Map();

    for (const r of clean) {
        const cleanNorm = r.parsed.normTitle || normKey(r.parsed.title);
        // Merge by IMDb ID when present; otherwise by type + normalized title (so "Show S01" and "Show 2022 S01" merge cleanly).
        const keyBase = r.imdbId
            ? `imdb:${r.imdbId}`
            : `${r.parsed.type}:${cleanNorm}`;
        if (!keyBase || keyBase.endsWith(':')) continue;

        let g = groups.get(keyBase);
        if (!g) {
            g = {
                key: keyBase,
                title: r.parsed.title,
                normTitle: r.parsed.normTitle,
                year: r.parsed.year,
                type: r.parsed.type,
                imdbId: r.imdbId,
                tmdbId: r.tmdbId,
                isForeign: r.parsed.isForeign,
                languages: new Set(),
                releases: [],
                totalSeeders: 0,
                totalLeechers: 0,
                totalGrabs: 0,
                maxSeeders: 0,
                hasPack: false,
                resolutions: new Set(),
                newestDate: null,
            };
            groups.set(keyBase, g);
        }

        g.releases.push(r);
        g.totalSeeders += r.seeders;
        g.totalLeechers += r.leechers;
        g.totalGrabs += r.grabs;
        if (r.seeders > g.maxSeeders) g.maxSeeders = r.seeders;
        if (r.parsed.isPack) g.hasPack = true;
        if (r.parsed.isForeign) g.isForeign = true;
        if (r.parsed.resolution) g.resolutions.add(r.parsed.resolution);
        for (const lang of r.parsed.languages) g.languages.add(lang);
        if (!g.imdbId && r.imdbId) g.imdbId = r.imdbId;
        if (!g.tmdbId && r.tmdbId) g.tmdbId = r.tmdbId;
        if (!g.year && r.parsed.year) g.year = r.parsed.year;
        if (r.publishDate && (!g.newestDate || r.publishDate > g.newestDate)) g.newestDate = r.publishDate;
    }

    // Second pass: fold any title-keyed group into an IMDb-keyed group with the same type + normalized title.
    const byImdbNorm = new Map();
    for (const [k, g] of groups.entries()) {
        if (k.startsWith('imdb:') && g.normTitle) {
            byImdbNorm.set(`${g.type}:${g.normTitle}`, g);
        }
    }
    for (const [k, g] of [...groups.entries()]) {
        if (k.startsWith('imdb:')) continue;
        const target = byImdbNorm.get(`${g.type}:${g.normTitle}`);
        if (!target) continue;
        target.releases.push(...g.releases);
        target.totalSeeders += g.totalSeeders;
        target.totalLeechers += g.totalLeechers;
        target.totalGrabs += g.totalGrabs;
        if (g.maxSeeders > target.maxSeeders) target.maxSeeders = g.maxSeeders;
        if (g.hasPack) target.hasPack = true;
        if (g.isForeign) target.isForeign = true;
        for (const res of g.resolutions) target.resolutions.add(res);
        for (const lang of g.languages) target.languages.add(lang);
        if (!target.year && g.year) target.year = g.year;
        if (g.newestDate && (!target.newestDate || g.newestDate > target.newestDate)) target.newestDate = g.newestDate;
        groups.delete(k);
    }

    const list = [];
    for (const g of groups.values()) {
        g.releases.sort((a, b) => swarmScore(b) - swarmScore(a));
        const score = (g.maxSeeders * 1.0) + (g.totalSeeders * 0.25) + (g.totalLeechers * 0.35) + (g.hasPack ? 20 : 0);
        list.push({
            key: g.key,
            title: g.title,
            normTitle: g.normTitle,
            year: g.year,
            type: g.type,
            imdbId: g.imdbId,
            tmdbId: g.tmdbId,
            isForeign: g.isForeign,
            languages: [...g.languages],
            releaseCount: g.releases.length,
            hasPack: g.hasPack,
            maxSeeders: g.maxSeeders,
            totalSeeders: g.totalSeeders,
            totalLeechers: g.totalLeechers,
            totalGrabs: g.totalGrabs,
            resolutions: [...g.resolutions],
            newestDate: g.newestDate,
            swarmScore: Math.round(score),
            topRelease: g.releases[0],
            releases: g.releases.slice(0, 30),
        });
    }

    list.sort((a, b) => b.swarmScore - a.swarmScore || b.maxSeeders - a.maxSeeders);
    return list.slice(0, limit);
}

/** Sort individual search results. */
function sortReleases(releases, sort = 'seeders') {
    const arr = [...releases];
    const resRank = { '4K': 4, '1080p': 3, '720p': 2, '480p': 1 };
    arr.sort((a, b) => {
        if (sort === 'size') return (b.size || 0) - (a.size || 0);
        if (sort === 'newest') return String(b.publishDate || '').localeCompare(String(a.publishDate || ''));
        if (sort === 'score') {
            const pa = (resRank[a.parsed.resolution] || 0) * 100 + (a.parsed.isPack ? 50 : 0) + Math.min(a.seeders, 300);
            const pb = (resRank[b.parsed.resolution] || 0) * 100 + (b.parsed.isPack ? 50 : 0) + Math.min(b.seeders, 300);
            return pb - pa;
        }
        return (b.seeders - a.seeders) || (b.leechers - a.leechers);
    });
    return arr;
}

module.exports = { normalizeResult, dedupeReleases, groupByTitle, sortReleases, swarmScore, extractInfoHash };
