'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { openDb } = require('../../../server/db');
const { fakeCtx } = require('../../../server/plugins/testing');
const { register } = require('../server');

async function makeServer({ env = {}, isKid = false, isAdmin = true } = {}) {
    const app = express();
    app.use(express.json());
    const db = openDb(':memory:');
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
        },
    });

    const plugin = register(fake.ctx);
    const server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    const close = () => {
        global.fetch = origFetch;
        return new Promise((resolve) => server.close(resolve));
    };
    return { base, plugin, added, close };
}

test('disables itself cleanly when PROWLARR env vars are missing', () => {
    const db = openDb(':memory:');
    const fake = fakeCtx({
        id: 'torrents',
        db,
        env: {},
    });
    register(fake.ctx);
    assert.ok(fake.disabled() && fake.disabled().includes('PROWLARR'));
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
