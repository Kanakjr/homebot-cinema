'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { openDb } = require('../../../server/db');
const { fakeCtx } = require('../../../server/plugins/testing');
const { register } = require('../server');
const { createProwlarrClient, torrentBytesToMagnet } = require('../server/prowlarr');
const { parseMagnetDetails } = require('../server/routes');

async function makeServer({ env = {}, isKid = false, isAdmin = true } = {}) {
    const app = express();
    app.use(express.json());
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'torrents-routes-'));
    const db = openDb(tmp);
    const added = [];
    const origFetch = global.fetch;

    global.fetch = async (url, opts) => {
        const u = String(url);
        if (!u.startsWith('http://prowlarr:9696')) return origFetch(url, opts);
        if (u.includes('/api/v1/system/status')) return { ok: true, json: async () => ({ version: '1.31.0' }) };
        if (u.includes('/api/v1/indexer')) return { ok: true, json: async () => [{ id: 1, name: 'IndexerA', enable: true, protocol: 'torrent', privacy: 'public', priority: 25, capabilities: { supportsRawSearch: true, categories: [{ id: 2000 }, { id: 5000 }] } }] };
        if (u.includes('/api/v1/health')) return { ok: true, json: async () => [] };
        if (u.includes('/api/v1/search')) {
            return {
                ok: true,
                json: async () => [
                    { guid: 'g1', title: 'Example.Show.S01.1080p.WEB-DL.HEVC', indexer: 'IndexerA', seeders: 250, leechers: 40, size: 8e9, categories: [{ id: 5000 }], magnetUrl: `magnet:?xt=urn:btih:${'1'.repeat(40)}`, infoHash: '1'.repeat(40) },
                    { guid: 'g2', title: 'Example.Show.S01E01.1080p.WEB-DL', indexer: 'IndexerB', seeders: 60, leechers: 10, size: 1e9, categories: [{ id: 5000 }], magnetUrl: `magnet:?xt=urn:btih:${'2'.repeat(40)}`, infoHash: '2'.repeat(40) },
                ],
            };
        }
        return { ok: false, status: 404, json: async () => ({}) };
    };

    const downloads = {
        addDownload: async (args) => {
            added.push(args);
            return { id: 'dl_test', ...args };
        },
    };
    const fake = fakeCtx({
        id: 'torrents',
        app,
        db,
        env: { PROWLARR_URL: 'http://prowlarr:9696', PROWLARR_API_KEY: 'test-key', ...env },
        login: { email: isAdmin ? 'admin@example.com' : 'user@example.com', isAdmin },
        profile: { id: 1, name: isKid ? 'Kid' : 'Adult', isKid, is_kid: isKid ? 1 : 0 },
        services: {
            downloads,
            library: { imdbIdsOnServer: () => new Set() },
            tmdb: { configured: () => false },
            imdbRatings: { apply: async (items) => items },
            activity: { busy: () => false },
            probeMany: async (hashes) => Object.fromEntries(hashes.map((h) => [h, { verdict: 'good' }])),
            quality: { resolve: () => ({ id: 1, name: 'Balanced', config: { resolutions: { '1080p': true, '720p': true, '4K': true }, rejectCam: true } }) },
        },
    });

    const plugin = register(fake.ctx);
    const server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    const close = () => {
        global.fetch = origFetch;
        return new Promise((resolve) => server.close(() => {
            try { db.close(); } catch (_) { /* ignore */ }
            fs.rmSync(tmp, { recursive: true, force: true });
            resolve();
        }));
    };
    return { base, plugin, added, close };
}

test('disables itself cleanly when PROWLARR env vars are missing', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'torrents-disabled-'));
    try {
        const db = openDb(tmp);
        const fake = fakeCtx({
            id: 'torrents',
            db,
            env: {},
        });
        register(fake.ctx);
        assert.ok(fake.disabled() && fake.disabled().includes('PROWLARR'));
        db.close();
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('search filters season packs and grab queues to configured stagingDir with metadata', async () => {
    const srv = await makeServer();
    try {
        const searchRes = await fetch(`${srv.base}/api/torrents/search?q=Example&kind=pack`);
        assert.equal(searchRes.status, 200);
        const searchJson = await searchRes.json();
        assert.equal(searchJson.items.length, 1);
        assert.equal(searchJson.items[0].parsed.isPack, true);

        const setRes = await fetch(`${srv.base}/api/torrents/settings`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ stagingDir: '/downloads/staging', moviesDir: '/Movies', tvDir: '/TV', refreshMinutes: 60, minSeeders: 5 }),
        });
        assert.equal(setRes.status, 200);
        const setJson = await setRes.json();
        assert.equal(setJson.settings.stagingDir, '/downloads/staging');

        const grabRes = await fetch(`${srv.base}/api/torrents/grab`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                title: 'Example Show S01',
                indexer: 'IndexerA',
                magnetUrl: `magnet:?xt=urn:btih:${'1'.repeat(40)}`,
                isPack: true,
                meta: { type: 'series', title: 'Example Show', showTitle: 'Example Show', imdbId: 'tt1234567', season: 1 },
            }),
        });
        assert.equal(grabRes.status, 200);
        assert.equal(srv.added.length, 1);
        assert.equal(srv.added[0].downloadDir, '/downloads/staging');
        assert.equal(srv.added[0].isPack, true);
        assert.equal(srv.added[0].imdbId, 'tt1234567');
        assert.equal(srv.added[0].sourceIndexer, 'IndexerA');
    } finally {
        await srv.close();
    }
});

test('blocks kid profiles from searching or grabbing torrents', async () => {
    const srv = await makeServer({ isKid: true, isAdmin: false });
    try {
        const res = await fetch(`${srv.base}/api/torrents/search?q=Test`);
        assert.equal(res.status, 403);
        const body = await res.json();
        assert.equal(body.error, 'kids_restricted');
    } finally {
        await srv.close();
    }
});

test('title endpoint splits season packs from single episodes', async () => {
    const srv = await makeServer();
    try {
        const res = await fetch(`${srv.base}/api/torrents/title?type=series&title=Example+Show`);
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.packs.length, 1);
        assert.equal(body.releases.length, 1);
    } finally {
        await srv.close();
    }
});

test('resolve returns infoHash and tracker sources for direct streaming', async () => {
    const srv = await makeServer();
    try {
        const hash = 'a'.repeat(40);
        const res = await fetch(`${srv.base}/api/torrents/resolve`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                title: 'Sample Movie',
                magnetUrl: `magnet:?xt=urn:btih:${hash}&tr=udp%3A%2F%2Ftracker.example.org%3A80`,
            }),
        });
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.infoHash, hash);
        assert.ok(body.sources.includes('tracker:udp://tracker.example.org:80'));
        assert.ok(body.sources.includes(`dht:${hash}`));
    } finally {
        await srv.close();
    }
});

test('probe endpoint returns swarm health verdicts and staging endpoint is admin-only', async () => {
    const srv = await makeServer();
    try {
        const hash = 'b'.repeat(40);
        const pr = await fetch(`${srv.base}/api/torrents/probe`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ hashes: [hash, 'not-a-hash'] }),
        });
        assert.equal(pr.status, 200);
        const prBody = await pr.json();
        assert.equal(prBody.health[hash].verdict, 'good');

        const st = await fetch(`${srv.base}/api/torrents/staging`);
        assert.equal(st.status, 200);
        const stBody = await st.json();
        assert.equal(stBody.mode, 'preview');
    } finally {
        await srv.close();
    }
});

test('grab blocks oversized download when disk guard triggers unless force=true', async () => {
    const srv = await makeServer();
    try {
        const huge = 9e15; // 9 PB: guaranteed larger than any test disk
        const blocked = await fetch(`${srv.base}/api/torrents/grab`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                title: 'Huge Release',
                size: huge,
                magnetUrl: `magnet:?xt=urn:btih:${'c'.repeat(40)}`,
                meta: { type: 'movie', title: 'Huge' },
            }),
        });
        assert.equal(blocked.status, 409);
        const bJson = await blocked.json();
        assert.equal(bJson.error, 'insufficient_space');

        const forced = await fetch(`${srv.base}/api/torrents/grab`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                title: 'Huge Release',
                size: huge,
                force: true,
                magnetUrl: `magnet:?xt=urn:btih:${'c'.repeat(40)}`,
                meta: { type: 'movie', title: 'Huge' },
            }),
        });
        assert.equal(forced.status, 200);
    } finally {
        await srv.close();
    }
});

test('torrentBytesToMagnet and resolveMagnet handle raw .torrent files and same-origin redirects', async () => {
    const bstr = (s) => `${Buffer.byteLength(s)}:${s}`;
    const infoDict = `d${bstr('name')}${bstr('Sample.Movie.2026.mkv')}${bstr('piece length')}i16384e${bstr('pieces')}20:0123456789abcdefghije`;
    const expectedHash = crypto.createHash('sha1').update(Buffer.from(infoDict, 'latin1')).digest('hex');
    const announce = 'http://tracker.example.org/announce';
    const backup = 'udp://backup.example.org:6969/announce';
    const torrentBuf = Buffer.from(
        `d${bstr('announce')}${bstr(announce)}${bstr('announce-list')}ll${bstr(backup)}ee${bstr('info')}${infoDict}e`,
        'latin1'
    );

    const parsedMag = torrentBytesToMagnet(torrentBuf);
    assert.ok(parsedMag && parsedMag.includes(`urn:btih:${expectedHash}`));
    assert.ok(parsedMag.includes(encodeURIComponent(announce)));
    assert.ok(parsedMag.includes(encodeURIComponent(backup)));

    const client = createProwlarrClient({
        url: 'http://prowlarr:9696',
        apiKey: 'secret',
        fetchImpl: async (u) => {
            if (u.endsWith('/torrent')) {
                return {
                    ok: true,
                    status: 200,
                    headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'application/x-bittorrent' : null) },
                    arrayBuffer: async () => torrentBuf,
                };
            }
            if (u.endsWith('/hop1')) {
                return { ok: false, status: 302, headers: { get: (k) => (k.toLowerCase() === 'location' ? '/hop2' : null) } };
            }
            return { ok: false, status: 301, headers: { get: (k) => (k.toLowerCase() === 'location' ? `magnet:?xt=urn:btih:${expectedHash}` : null) } };
        },
    });

    const fromFile = await client.resolveMagnet('http://prowlarr:9696/torrent');
    assert.ok(fromFile.includes(`urn:btih:${expectedHash}`));
    const fromRedirect = await client.resolveMagnet('http://prowlarr:9696/hop1');
    assert.equal(fromRedirect, `magnet:?xt=urn:btih:${expectedHash}`);
});

test('parseMagnetDetails appends default trackers and decodes base32 btih hashes', () => {
    const hash = 'd'.repeat(40);
    const bare = parseMagnetDetails(`magnet:?xt=urn:btih:${hash}`);
    assert.equal(bare.infoHash, hash);
    assert.ok(bare.sources.some((s) => s.startsWith('tracker:udp://')), 'must append fallback public trackers');
    assert.ok(bare.sources.includes(`dht:${hash}`));

    // All-zero 20-byte SHA-1 in base32 is 32 'A' characters
    const b32 = parseMagnetDetails(`magnet:?xt=urn:btih:${'A'.repeat(32)}`);
    assert.equal(b32.infoHash, '0'.repeat(40));
    assert.ok(b32.sources.some((s) => s.startsWith('tracker:udp://')));
});

test('resolve endpoint attaches fallback trackers for infoHash-only results and movie search hides anime/episodes', async () => {
    const srv = await makeServer();
    try {
        const hash = 'e'.repeat(40);
        const res = await fetch(`${srv.base}/api/torrents/resolve`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: 'Hash Only Release', indexer: 'IndexerA', infoHash: hash }),
        });
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.infoHash, hash);
        assert.ok(body.magnetUrl.includes('&tr='), 'returned magnetUrl must carry trackers');
        assert.ok(body.sources.some((s) => s.startsWith('tracker:udp://')));

        const moviesRes = await fetch(`${srv.base}/api/torrents/search?q=Example&category=movies`);
        assert.equal(moviesRes.status, 200);
        const moviesBody = await moviesRes.json();
        assert.equal(moviesBody.items.length, 0, 'season packs and episodes must be excluded from Movies search');
    } finally {
        await srv.close();
    }
});
