'use strict';
// Lightweight client for Prowlarr v1 REST API.
// Uses global fetch (Node 20+) with strict timeouts and never logs the API key.

const crypto = require('crypto');

const DEFAULT_TIMEOUT_MS = 40000;
const MAX_REDIRECT_HOPS = 3;
const MAX_TORRENT_BYTES = 5 * 1024 * 1024;

function decodeBencodeAt(buf, pos, capture = null) {
    if (pos >= buf.length) return null;
    const ch = buf[pos];
    if (ch === 0x69) { // i<num>e
        const end = buf.indexOf(0x65, pos + 1);
        if (end === -1) return null;
        return { value: Number(buf.subarray(pos + 1, end).toString('ascii')), next: end + 1 };
    }
    if (ch >= 0x30 && ch <= 0x39) { // <len>:<bytes>
        const colon = buf.indexOf(0x3a, pos);
        if (colon === -1) return null;
        const len = parseInt(buf.subarray(pos, colon).toString('ascii'), 10);
        if (!Number.isFinite(len) || len < 0) return null;
        const start = colon + 1;
        const end = start + len;
        if (end > buf.length) return null;
        return { value: buf.subarray(start, end), next: end };
    }
    if (ch === 0x6c) { // l<items>e
        const items = [];
        let cur = pos + 1;
        while (cur < buf.length && buf[cur] !== 0x65) {
            const entry = decodeBencodeAt(buf, cur, null);
            if (!entry) return null;
            items.push(entry.value);
            cur = entry.next;
        }
        if (cur >= buf.length) return null;
        return { value: items, next: cur + 1 };
    }
    if (ch === 0x64) { // d<key><val>...e
        const dict = {};
        let cur = pos + 1;
        while (cur < buf.length && buf[cur] !== 0x65) {
            const k = decodeBencodeAt(buf, cur, null);
            if (!k || !Buffer.isBuffer(k.value)) return null;
            const key = k.value.toString('utf8');
            const valStart = k.next;
            const v = decodeBencodeAt(buf, valStart, null);
            if (!v) return null;
            if (capture && key === 'info') {
                capture.infoStart = valStart;
                capture.infoEnd = v.next;
            }
            dict[key] = v.value;
            cur = v.next;
        }
        if (cur >= buf.length) return null;
        return { value: dict, next: cur + 1 };
    }
    return null;
}

/** Parse raw .torrent bytes into a magnet URI using SHA-1 of the exact bencoded info dictionary. */
function torrentBytesToMagnet(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 2 || buf.length > MAX_TORRENT_BYTES || buf[0] !== 0x64) return null;
    const capture = { infoStart: -1, infoEnd: -1 };
    const root = decodeBencodeAt(buf, 0, capture);
    if (!root || typeof root.value !== 'object' || capture.infoStart < 0 || capture.infoEnd <= capture.infoStart) return null;
    const infoHash = crypto.createHash('sha1').update(buf.subarray(capture.infoStart, capture.infoEnd)).digest('hex');
    const info = root.value.info && typeof root.value.info === 'object' ? root.value.info : {};
    const name = Buffer.isBuffer(info.name) ? info.name.toString('utf8') : '';
    const trackers = new Set();
    if (Buffer.isBuffer(root.value.announce)) {
        const u = root.value.announce.toString('utf8').trim();
        if (u) trackers.add(u);
    }
    if (Array.isArray(root.value['announce-list'])) {
        for (const tier of root.value['announce-list']) {
            if (!Array.isArray(tier)) continue;
            for (const entry of tier) {
                if (!Buffer.isBuffer(entry)) continue;
                const u = entry.toString('utf8').trim();
                if (u) trackers.add(u);
                if (trackers.size >= 15) break;
            }
            if (trackers.size >= 15) break;
        }
    }
    let mag = `magnet:?xt=urn:btih:${infoHash}`;
    if (name) mag += `&dn=${encodeURIComponent(name)}`;
    for (const tr of trackers) mag += `&tr=${encodeURIComponent(tr)}`;
    return mag;
}

function createProwlarrClient({ url, apiKey, fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS, log = null }) {
    const baseUrl = String(url || '').replace(/\/+$/, '');
    const key = String(apiKey || '').trim();

    const configured = () => Boolean(baseUrl && key);

    async function request(pathname, { method = 'GET', query, body, timeout = timeoutMs, redirect = 'manual' } = {}) {
        if (!configured()) throw Object.assign(new Error('prowlarr_not_configured'), { status: 503 });
        const u = new URL(`${baseUrl}${pathname}`);
        if (query) {
            for (const [k, v] of Object.entries(query)) {
                if (v === undefined || v === null || v === '') continue;
                if (Array.isArray(v)) {
                    for (const item of v) u.searchParams.append(k, String(item));
                } else {
                    u.searchParams.set(k, String(v));
                }
            }
        }
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeout);
        try {
            const res = await fetchImpl(u.toString(), {
                method,
                redirect,
                signal: ctrl.signal,
                headers: {
                    'X-Api-Key': key,
                    'Accept': 'application/json',
                    ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
                },
                body: body !== undefined ? JSON.stringify(body) : undefined,
            });
            return res;
        } finally {
            clearTimeout(timer);
        }
    }

    async function getJson(pathname, query, opts) {
        const res = await request(pathname, { query, ...opts });
        if (!res.ok) {
            const err = new Error(`prowlarr_http_${res.status}`);
            err.status = res.status === 401 || res.status === 403 ? 502 : 502;
            throw err;
        }
        return res.json();
    }

    async function status() {
        if (!configured()) return { configured: false, reachable: false, indexers: [], health: [] };
        try {
            const [sys, indexers, health] = await Promise.all([
                getJson('/api/v1/system/status', null, { timeout: 8000 }),
                getJson('/api/v1/indexer', null, { timeout: 8000 }).catch(() => []),
                getJson('/api/v1/health', null, { timeout: 8000 }).catch(() => []),
            ]);
            const list = Array.isArray(indexers) ? indexers.map((ix) => ({
                id: ix.id,
                name: ix.name,
                enable: !!ix.enable,
                protocol: ix.protocol,
                privacy: ix.privacy,
                priority: ix.priority,
                supportsSearch: !!(ix.capabilities && ix.capabilities.supportsRawSearch),
                categories: Array.isArray(ix.capabilities && ix.capabilities.categories)
                    ? ix.capabilities.categories.map((c) => c.id)
                    : [],
            })) : [];
            const issues = Array.isArray(health) ? health.map((h) => ({
                source: h.source,
                type: h.type,
                message: h.message,
            })) : [];
            return {
                configured: true,
                reachable: true,
                version: sys && sys.version ? sys.version : null,
                indexerCount: list.length,
                enabledCount: list.filter((i) => i.enable).length,
                indexers: list,
                health: issues,
            };
        } catch (e) {
            return {
                configured: true,
                reachable: false,
                error: e.name === 'AbortError' ? 'timeout' : e.message,
                indexers: [],
                health: [],
            };
        }
    }

    let fastIdsCache = { ids: [], at: 0 };

    /** Indexers without proxy tags (direct/fast, typically < 1.5 s). Cached for 10 min. */
    async function fastIndexerIds() {
        if (Date.now() - fastIdsCache.at < 10 * 60 * 1000 && fastIdsCache.ids.length) {
            return fastIdsCache.ids;
        }
        try {
            const list = await getJson('/api/v1/indexer', null, { timeout: 6000 });
            const ids = Array.isArray(list)
                ? list.filter((ix) => ix && ix.enable && (!Array.isArray(ix.tags) || ix.tags.length === 0)).map((ix) => ix.id)
                : [];
            fastIdsCache = { ids, at: Date.now() };
            return ids;
        } catch (_) {
            return fastIdsCache.ids;
        }
    }

    /**
     * Query Prowlarr across enabled torrent indexers.
     * categories: array of Torznab category IDs (e.g. [2000] Movies, [5000] TV).
     */
    async function search({ query = '', type = 'search', categories = [], limit = 100, offset = 0, indexerIds = [], timeout = 45000 } = {}) {
        const params = {
            query: String(query || '').trim(),
            type,
            categories: categories.filter((c) => Number.isFinite(Number(c))),
            indexerIds: indexerIds.filter((i) => Number.isFinite(Number(i))),
            limit: Math.min(Math.max(Number(limit) || 100, 1), 200),
            offset: Math.max(Number(offset) || 0, 0),
        };
        const data = await getJson('/api/v1/search', params, { timeout });
        return Array.isArray(data) ? data : [];
    }

    /**
     * Resolve a Prowlarr downloadUrl (redirecting to a magnet: URI or returning .torrent bytes) into a magnet link.
     * Follows up to MAX_REDIRECT_HOPS same-origin redirects and parses raw .torrent files in memory.
     * Returns the magnet string if found, or the original downloadUrl as fallback.
     */
    async function resolveMagnet(downloadUrl) {
        if (!downloadUrl) return null;
        if (String(downloadUrl).startsWith('magnet:')) return downloadUrl;
        // Only follow Prowlarr proxy download links that point to our own configured baseUrl.
        let current;
        try {
            current = new URL(downloadUrl);
        } catch (_) {
            return null;
        }
        const own = new URL(baseUrl);
        if (current.origin !== own.origin) return downloadUrl;

        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 15000);
        try {
            for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
                const res = await fetchImpl(current.toString(), {
                    method: 'GET',
                    redirect: 'manual',
                    signal: ctrl.signal,
                    headers: { 'X-Api-Key': key },
                });
                const loc = res.headers && typeof res.headers.get === 'function' ? res.headers.get('location') : null;
                if (loc) {
                    if (loc.startsWith('magnet:')) return loc;
                    let nextUrl;
                    try { nextUrl = new URL(loc, current); } catch (_) { break; }
                    if (nextUrl.origin === own.origin && hop < MAX_REDIRECT_HOPS) {
                        current = nextUrl;
                        continue;
                    }
                    break;
                }
                const ct = res.headers && typeof res.headers.get === 'function' ? String(res.headers.get('content-type') || '').toLowerCase() : '';
                if (res.ok && typeof res.arrayBuffer === 'function') {
                    const buf = Buffer.from(await res.arrayBuffer());
                    if (ct.includes('bittorrent') || ct.includes('octet-stream') || (buf.length > 0 && buf[0] === 0x64)) {
                        const mag = torrentBytesToMagnet(buf);
                        if (mag) return mag;
                    }
                } else if (log && log.warn) {
                    log.warn(`[torrents] resolveMagnet HTTP ${res.status || 'err'} (${ct || 'no-ct'})`);
                }
                break;
            }
            return downloadUrl;
        } catch (e) {
            if (log && log.warn) log.warn('[torrents] resolveMagnet failed:', e.name === 'AbortError' ? 'timeout' : e.message);
            return downloadUrl;
        } finally {
            clearTimeout(timer);
        }
    }

    return { configured, status, search, fastIndexerIds, resolveMagnet, baseUrl };
}

module.exports = { createProwlarrClient, torrentBytesToMagnet };
