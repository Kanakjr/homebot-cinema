'use strict';
// Lightweight client for Prowlarr v1 REST API.
// Uses global fetch (Node 20+) with strict timeouts and never logs the API key.

const DEFAULT_TIMEOUT_MS = 40000;

function createProwlarrClient({ url, apiKey, fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS }) {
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
     * Resolve a Prowlarr downloadUrl (which typically redirects to a magnet: URI) into a magnet link.
     * Returns the magnet string if found, or the original downloadUrl as fallback.
     */
    async function resolveMagnet(downloadUrl) {
        if (!downloadUrl) return null;
        if (String(downloadUrl).startsWith('magnet:')) return downloadUrl;
        // Only follow Prowlarr proxy download links that point to our own configured baseUrl.
        let target;
        try {
            target = new URL(downloadUrl);
        } catch (_) {
            return null;
        }
        const own = new URL(baseUrl);
        if (target.origin !== own.origin) return downloadUrl;

        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 12000);
        try {
            const res = await fetchImpl(target.toString(), {
                method: 'GET',
                redirect: 'manual',
                signal: ctrl.signal,
                headers: { 'X-Api-Key': key },
            });
            const loc = res.headers && typeof res.headers.get === 'function' ? res.headers.get('location') : null;
            if (loc && loc.startsWith('magnet:')) return loc;
            return downloadUrl;
        } catch (_) {
            return downloadUrl;
        } finally {
            clearTimeout(timer);
        }
    }

    return { configured, status, search, fastIndexerIds, resolveMagnet, baseUrl };
}

module.exports = { createProwlarrClient };
