'use strict';
// Fetches video file list for a multi-file season pack / collection from the local streaming server
// so clicking Play on a pack lets the viewer pick an exact episode (fileIdx) instead of guessing.

const http = require('http');
const { parseName, isVideoFile } = require('../../../server/sdk');

const HASH_RE = /^[a-f0-9]{40}$/i;
const SAMPLE_RE = /(^|[\s._/-])sample([\s._-]|$)/i;

function createPackFilesClient({ host = 'stremio-streaming-server', port = 11470, httpImpl = http }) {
    function postJson(pathname, body, timeout = 8000) {
        const data = JSON.stringify(body);
        return new Promise((resolve) => {
            const req = httpImpl.request({
                hostname: host,
                port,
                path: pathname,
                method: 'POST',
                timeout,
                headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
            }, (res) => {
                let raw = '';
                res.setEncoding('utf8');
                res.on('data', (c) => { raw += c; });
                res.on('end', () => {
                    try { resolve(JSON.parse(raw)); } catch (_) { resolve(null); }
                });
            });
            req.on('timeout', () => { req.destroy(); resolve(null); });
            req.on('error', () => resolve(null));
            req.end(data);
        });
    }

    function getJson(pathname, timeout = 5000) {
        return new Promise((resolve) => {
            const req = httpImpl.get({ hostname: host, port, path: pathname, timeout }, (res) => {
                let raw = '';
                res.setEncoding('utf8');
                res.on('data', (c) => { raw += c; });
                res.on('end', () => {
                    if (res.statusCode !== 200) return resolve(null);
                    try { resolve(JSON.parse(raw)); } catch (_) { resolve(null); }
                });
            });
            req.on('timeout', () => { req.destroy(); resolve(null); });
            req.on('error', () => resolve(null));
        });
    }

    async function listFiles(infoHash, sources = [], { waitMs = 12000 } = {}) {
        const key = String(infoHash || '').toLowerCase();
        if (!HASH_RE.test(key)) throw Object.assign(new Error('invalid_infohash'), { status: 400 });

        const cleanSources = Array.isArray(sources) && sources.length
            ? sources.filter((s) => typeof s === 'string').slice(0, 20)
            : [`dht:${key}`];
        if (!cleanSources.includes(`dht:${key}`)) cleanSources.push(`dht:${key}`);

        await postJson(`/${key}/create`, {
            torrent: { infoHash: key },
            peerSearch: { sources: cleanSources, min: 40, max: 200 },
            guessFileIdx: false,
        });

        const deadline = Date.now() + waitMs;
        let files = null;
        while (Date.now() < deadline) {
            const stats = await getJson(`/${key}/stats.json`, 4000);
            if (stats && Array.isArray(stats.files) && stats.files.length > 0) {
                files = stats.files;
                break;
            }
            await new Promise((r) => setTimeout(r, 900));
        }
        if (!files) return { infoHash: key, ready: false, files: [] };

        const mapped = [];
        files.forEach((f, idx) => {
            const name = String((f && (f.name || f.path)) || '');
            if (!name || !isVideoFile(name) || SAMPLE_RE.test(name)) return;
            const parsed = parseName(name);
            const season = parsed.season;
            const episode = parsed.episode;
            const epTag = season !== null && season !== undefined && episode !== null && episode !== undefined
                ? `S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`
                : null;
            mapped.push({
                fileIdx: idx,
                name: name.split('/').pop(),
                path: name,
                size: Number(f.length || f.size) || 0,
                season,
                episode,
                label: epTag || name.split('/').pop(),
            });
        });

        mapped.sort((a, b) => {
            if (a.season !== null && a.season !== undefined && b.season !== null && b.season !== undefined && a.season !== b.season) return a.season - b.season;
            if (a.episode !== null && a.episode !== undefined && b.episode !== null && b.episode !== undefined && a.episode !== b.episode) return a.episode - b.episode;
            return a.name.localeCompare(b.name);
        });

        return { infoHash: key, ready: true, files: mapped };
    }

    return { listFiles };
}

module.exports = { createPackFilesClient };
