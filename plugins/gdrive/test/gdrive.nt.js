'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const { register } = require('../server');
const { fakeCtx } = require('../../../server/plugins/testing');
const { openDb } = require('../../../server/db');
const { Library, COLD_MARKER } = require('../../../server/library/library');

test('inactive until extra roots are configured', () => {
    const { ctx, disabled, hooks } = fakeCtx({ id: 'gdrive', app: express() });
    register(ctx);
    assert.match(disabled(), /LIBRARY_EXTRA_MOVIES_DIRS/);
    assert.equal(hooks.count('library.roots'), 0);
});

test('provides cold roots to the core library through the library.roots hook', async () => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gd-')));
    const touch = (p, n = 2) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, Buffer.alloc(n)); };
    touch(path.join(base, 'Movies', 'Local.Film.2024.1080p.mkv'));
    touch(path.join(base, 'Drive', 'Cloud.Film.2020.1080p.mkv'));
    touch(path.join(base, 'Drive', COLD_MARKER), 0);
    fs.mkdirSync(path.join(base, 'TV'));
    const db = openDb(base, ':memory:');
    const app = express();
    let lib = null; // the core library reads the hook; the plugin's status route reads the library (late-bound for the test)
    const { ctx, hooks } = fakeCtx({
        id: 'gdrive', app, db, env: { LIBRARY_EXTRA_MOVIES_DIRS: path.join(base, 'Drive') },
        services: { library: { coldRootList: () => lib.coldRootList(), coldRootOnline: (r) => lib.coldRootOnline(r) } },
    });
    lib = new Library({
        db, roots: { movie: path.join(base, 'Movies'), series: path.join(base, 'TV') }, fetchJson: async () => ({ metas: [] }), minBytes: 1,
        extraRoots: () => ({ movie: hooks.collect('library.roots').flatMap((r) => r.movie || []), series: [] }),
    });
    register(ctx);
    assert.equal(hooks.count('library.roots'), 1);
    await lib.scan();
    assert.deepEqual(lib.list().items.map((i) => i.title).sort(), ['Cloud Film', 'Local Film']);

    const srv = app.listen(0, '127.0.0.1');
    await require('node:events').once(srv, 'listening');
    try {
        const r = await (await fetch(`http://127.0.0.1:${srv.address().port}/api/gdrive/status`)).json();
        assert.deepEqual(r.roots, [{ path: path.join(base, 'Drive'), online: true }]);
    } finally { srv.close(); }
});

test('tiering plan fails closed when Transmission cannot be asked, and writes the plan into the plugin data dir', async () => {
    const db = openDb(fs.mkdtempSync(path.join(os.tmpdir(), 'gdp-')), ':memory:');
    const lib = { coldRootList: () => [], roots: { movie: '/Movies', series: '/TV' } };
    const app = express();
    let torrents = () => { throw new Error('transmission down'); };
    const { ctx, dataPath } = fakeCtx({
        id: 'gdrive', app, db, env: { LIBRARY_EXTRA_TV_DIRS: '/GDriveTV' },
        services: { library: lib, downloads: { transmission: { getTorrents: async () => torrents() } }, sentinel: { monitored: {} } },
    });
    register(ctx);
    const srv = app.listen(0, '127.0.0.1');
    await require('node:events').once(srv, 'listening');
    const url = `http://127.0.0.1:${srv.address().port}/api/gdrive/tiering/plan`;
    try {
        let r = await fetch(url, { method: 'POST' });
        assert.equal(r.status, 503);
        torrents = () => [];
        r = await (await fetch(url, { method: 'POST' })).json();
        assert.equal(r.count, 0);
        assert.equal(r.planDir, path.join(dataPath, 'plugin-data', 'gdrive', 'tiering'));
        assert.ok(fs.existsSync(path.join(r.planDir, 'Movies.txt')));
    } finally { srv.close(); }
});

test('tiering plan lists a movie that a profile finished', async () => {
    const db = require('../../../server/db').openDb(':memory:', ':memory:');
    const dir = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'tier-'));
    db.raw.exec('INSERT INTO profiles (id, name, created_at) VALUES (1, \'P\', \'x\')');
    db.raw.exec('INSERT INTO media_items (id, type, imdb_id, title, added_at) VALUES (1, \'movie\', \'tt1\', \'Film\', \'x\')');
    db.raw.exec('INSERT INTO media_files (media_item_id, path, mtime, added_at) VALUES (1, \'/Movies/Film/film.mkv\', 0, \'x\')');
    const item = { _id: 'tt1', type: 'movie', name: 'Film', state: { lastWatched: '2026-01-01T00:00:00Z', timesWatched: 1 } };
    db.raw.prepare('INSERT INTO profile_blobs (profile_id, key, json, updated_at) VALUES (1, \'library\', ?, \'x\')').run(JSON.stringify({ items: { tt1: item } }));
    const r = await require('../server').buildTieringPlan({
        raw: db.raw, outDir: dir, sentinel: {},
        library: { coldRootList: () => [], roots: { movie: '/Movies', series: '/TV' } },
        downloads: { transmission: { getTorrents: async () => [] } },
    });
    assert.equal(r.count, 1);
    require('fs').rmSync(dir, { recursive: true, force: true });
});
