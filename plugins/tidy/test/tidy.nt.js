'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const { openDb } = require('../../../server/db');
const { Library } = require('../../../server/library/library');
const DownloadsModule = require('../../../server/downloads_manager');
const { fakeCtx } = require('../../../server/plugins/testing');
const { register } = require('../server');
const { safeName, qualityTag } = require('../server/plan');

const DownloadsManager = DownloadsModule.DownloadsManager || DownloadsModule;
const OLD = new Date(Date.now() - 3600 * 1000);
const PACK = 'Lost (2004) Season 3 S03 + Extras (1080p BluRay x265)';

const CATALOG = {
    Lost: { id: 'tt0411008', name: 'Lost', releaseInfo: '2004-2010' },
    'The Northman': { id: 'tt11138512', name: 'The Northman', year: '2022' },
    Leviticus: { id: 'tt1000001', name: 'Leviticus: Part 1', year: '2026' },
};

async function setup(files, { torrents = [], minBytes = 5, episodes } = {}) {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tidy-')));
    const put = (rel, bytes = 10) => {
        const p = path.join(base, rel);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, Buffer.alloc(bytes, rel));
        fs.utimesSync(p, OLD, OLD);
        return p;
    };
    for (const d of ['Movies', 'TV', 'downloads']) fs.mkdirSync(path.join(base, d));
    files.forEach((f) => (Array.isArray(f) ? put(...f) : put(f)));
    const db = openDb(base, ':memory:');
    const library = new Library({
        db, roots: { movie: path.join(base, 'Movies'), series: path.join(base, 'TV') }, minBytes,
        fetchJson: async (url) => {
            const m = /\/meta\/\w+\/(tt\d+)\.json/.exec(url);
            if (m) return { meta: { name: 'Chosen: By Hand', year: m[1] === 'tt7654322' ? '2020' : '2026' } };
            const title = decodeURIComponent(/search=(.+)\.json/.exec(url)[1]);
            const hit = CATALOG[title];
            return { metas: hit ? [{ ...hit, name: title, imdb_id: hit.id }] : [] };
        },
    });
    const downloads = new DownloadsManager(base);
    downloads.transmission = { getTorrents: async () => { if (torrents === null) throw new Error('down'); return torrents.map((t) => ({ ...t, downloadDir: path.join(base, t.downloadDir) })); } };
    library.onMoved = (moves) => downloads.filesMoved(moves);
    await library.scan();
    const app = express();
    app.use(express.json());
    let time = Date.now();
    const { ctx } = fakeCtx({ id: 'tidy', app, db, services: { library, downloads } });
    const tidy = register(ctx, {
        now: () => time,
        getJson: async () => ({ meta: { videos: episodes || [{ season: 3, episode: 1, name: 'A Tale of Two Cities' }, { season: 3, number: 2, name: 'What? Who/Why: Exposé' }] } }),
    });
    const tree = () => {
        const out = [];
        const walk = (rel) => fs.readdirSync(path.join(base, rel), { withFileTypes: true }).forEach((e) => (e.isDirectory() ? walk(`${rel}/${e.name}`) : out.push(`${rel}/${e.name}`)));
        ['Movies', 'TV', 'downloads'].forEach(walk);
        return out.sort();
    };
    const rows = () => db.raw.prepare('SELECT f.id, f.path, f.season, f.episode, i.imdb_id, i.matched FROM media_files f JOIN media_items i ON i.id = f.media_item_id ORDER BY f.id').all().map((r) => ({ ...r, path: path.relative(base, r.path) }));
    const applyAll = async () => tidy.apply((await tidy.plan()).units.map((u) => u.id));
    return { base, put, db, library, downloads, tidy, tree, rows, applyAll, app, later: (ms) => { time += ms; } };
}

const FULL = [
    `TV/${PACK}/Lost (2004) - S03E01 - A Tale (1080p BluRay x265).mkv`,
    `TV/${PACK}/Lost (2004) - S03E01 - A Tale (1080p BluRay x265).mp4`,
    `TV/${PACK}/Lost (2004) - S03E01 - A Tale (1080p BluRay x265).en.srt`,
    `TV/${PACK}/Lost (2004) - S03E02 - X (1080p BluRay x265).mkv`,
    `TV/${PACK}/Featurettes/On Location/01. Making of.mkv`,
    [`TV/${PACK}/Featurettes/Tiny.mkv`, 2], // too small for the library, still an extra
    `TV/${PACK}/readme.txt`,
    `TV/${PACK}/.DS_Store`,
    'Movies/The Northman (2022) [2160p]/The.Northman.2022.2160p.HDR.WEB-DL.x265.mkv',
    'Movies/The Northman (2022) [2160p]/Subs/2_English.srt',
    'Movies/The Northman (2022) [2160p]/www.example.jpg',
    'Movies/The Northman (2022) [2160p]/poster.jpg',
    'Movies/The Northman (2022) [2160p]/notes.xyz',
    ['Movies/The Northman (2022) [2160p]/Sample/sample.mkv', 6],
    'Movies/www.example.com - Leviticus (2026) 1080p.mkv',
    'Movies/loose.txt',
    'downloads/photos/holiday.jpg',
    'downloads/photos/holiday.mp4',
];

test('organizes shows and films, keeps ids, matches and download records, and undo puts everything back', async () => {
    const t = await setup(FULL);
    const film = t.library.list({ type: 'movie' }).items.find((i) => i.title === 'Leviticus');
    await t.library.identify(film.id, 'tt7654321'); // matched by hand, to a name that parses differently
    const recFile = path.join(t.base, 'TV', PACK, 'Lost (2004) - S03E02 - X (1080p BluRay x265).mkv');
    t.downloads.downloads.r1 = { id: 'r1', filePath: recFile, downloadDir: path.dirname(recFile), status: 'completed' };
    const before = t.tree();
    const rowsBefore = t.rows();

    const r = await t.applyAll();
    assert.deepEqual(r.failed, []);
    const visible = t.tree().filter((f) => !f.includes('.cinema-trash'));
    const L = 'TV/Lost (2004)/Season 03';
    assert.deepEqual(visible, [
        'Movies/Chosen - By Hand (2026)/Chosen - By Hand (2026) (1080p).mkv',
        'Movies/The Northman (2022)/Subs/2_English.srt',
        'Movies/The Northman (2022)/The Northman (2022) (2160p HDR WEB-DL x265).mkv',
        'Movies/The Northman (2022)/poster.jpg',
        'Movies/The Northman (2022) [2160p]/notes.xyz',
        'Movies/loose.txt',
        `${L}/Extras/On Location/01. Making of.mkv`,
        `${L}/Extras/Tiny.mkv`,
        `${L}/Lost (2004) - S03E01 - A Tale of Two Cities (1080p BluRay x265).en.srt`,
        `${L}/Lost (2004) - S03E01 - A Tale of Two Cities (1080p BluRay x265).mkv`,
        `${L}/Lost (2004) - S03E01 - A Tale of Two Cities (1080p BluRay x265).mp4`,
        `${L}/Lost (2004) - S03E02 - What Who-Why - Exposé (1080p BluRay x265).mkv`,
        'downloads/photos/holiday.jpg',
        'downloads/photos/holiday.mp4',
    ].sort());
    assert.equal(t.downloads.downloads.r1.filePath, path.join(t.base, L, 'Lost (2004) - S03E02 - What Who-Why - Exposé (1080p BluRay x265).mkv'));
    assert.equal(t.downloads.downloads.r1.downloadDir, path.join(t.base, L));

    const listed = (await t.downloads.listDownloads()).completed.map((d) => d.id); // gone from Transmission, file still found
    assert.deepEqual(listed, ['r1']);
    assert.ok(t.downloads.downloads.r1.filePath.startsWith(path.join(t.base, L)));

    const strip = (rows) => rows.map((r) => ({ ...r, path: null }));
    assert.deepEqual(strip(t.rows()), strip(rowsBefore));
    const moved = t.rows();
    await t.library.scan();
    assert.deepEqual(t.rows(), moved, 'a rescan finds the same rows');
    assert.deepEqual((await t.tidy.plan()).units, [], 'a second check finds nothing to do');

    await t.tidy.undo(r.runId);
    assert.deepEqual(t.tree(), before);
    assert.equal(fs.existsSync(path.join(t.base, 'TV', 'Lost (2004)')), false);
    await t.library.scan();
    assert.deepEqual(t.rows(), rowsBefore);
    assert.equal(t.tidy.undo(r.runId), null, 'only once');
});

test('films whose year is not the match\'s are left alone', async () => {
    const t = await setup(['Movies/Leviticus (2026) 1080p.mkv']);
    const item = t.library.list().items[0];
    await t.library.identify(item.id, 'tt7654322'); // a 2020 film
    assert.equal((await t.tidy.plan()).skipped[0].reason, 'year_differs');
});

test('skips what Transmission holds, and refuses when it cannot be asked', async () => {
    const t = await setup(FULL, { torrents: [{ name: PACK, downloadDir: 'TV', files: [{ name: `${PACK}/readme.txt` }] }] });
    const p = await t.tidy.plan();
    assert.deepEqual(p.skipped.map((s) => [s.name, s.reason]), [[PACK, 'in_transmission']]);
    const down = await setup(FULL, { torrents: null });
    await assert.rejects(down.tidy.plan(), /transmission_unreachable/);
});

test('leaves unclear folders whole, with a reason', async () => {
    const reason = async (files, opt, change) => {
        const t = await setup(files, opt);
        if (change) change(t);
        const p = await t.tidy.plan();
        assert.deepEqual(p.units, []);
        return p.skipped.map((s) => s.reason);
    };
    assert.deepEqual(await reason(['Movies/Nobody Knows This (2021).mkv']), ['not_identified']);
    assert.deepEqual(await reason(['TV/Lost S03/Lost.S03E01E02.mkv']), ['episode_unclear']);
    assert.deepEqual(await reason(['TV/Lost S03/Lost.S03E01-E02.mkv']), ['episode_unclear']);
    assert.deepEqual(await reason(['TV/Lost S03/Lost.S03E01.mkv'], { episodes: [] }), ['no_episode_names']);
    assert.deepEqual(await reason(['Movies/The Northman (2022)/The.Northman.2022.mkv', ['Movies/The Northman (2022)/Making of.mkv', 6]]), ['several_videos']);
    assert.deepEqual(await reason(['TV/Lost S03/Lost.S03E01.mkv', 'TV/Lost 2004/Lost.S03E01.mkv']), ['name_taken', 'name_taken']);
    assert.deepEqual(await reason(['TV/Lost S03/Lost.S03E01.mkv'], {}, (t) => fs.utimesSync(path.join(t.base, 'TV/Lost S03/Lost.S03E01.mkv'), new Date(), new Date())), ['busy']);
});

test('apply runs only the previewed moves, and a failure rolls its folder back', async () => {
    const t = await setup(FULL);
    const p = await t.tidy.plan();
    t.put(`TV/${PACK}/more.nfo`);
    const lost = p.units.find((u) => u.name === PACK);
    assert.deepEqual((await t.tidy.apply([lost.id])).failed, [{ name: null, error: 'changed_since_preview' }]);

    const before = t.tree();
    const rows = t.rows();
    const unit = (await t.tidy.plan()).units.find((u) => u.name === PACK);
    const real = fs.renameSync;
    let n = 0;
    fs.renameSync = (...a) => { n += 1; if (n === 4) throw new Error('disk trouble'); return real(...a); };
    let r;
    try { r = await t.tidy.apply([unit.id]); } finally { fs.renameSync = real; }
    assert.equal(r.runId, null);
    assert.equal(r.failed[0].error, 'disk trouble');
    assert.deepEqual(t.tree(), before);
    assert.deepEqual(t.rows(), rows);
});

test('moveFiles never overwrites and never leaves its root', async () => {
    const t = await setup(FULL);
    const from = path.join(t.base, 'Movies/loose.txt');
    const move = (to) => () => t.library.moveFiles([{ from, to: path.join(t.base, to) }]);
    assert.throws(move('Movies/www.example.com - Leviticus (2026) 1080p.mkv'), /target_exists/);
    assert.throws(move('downloads/loose.txt'), /path_outside_library/);
    assert.throws(move('TV/loose.txt'), /path_outside_library/);
    fs.symlinkSync(path.join(t.base, 'downloads'), path.join(t.base, 'Movies/link'));
    assert.throws(move('Movies/link/loose.txt'), /path_outside_library/);
    assert.ok(fs.existsSync(from));
});

test('junk is deleted after 30 days, and only junk', async () => {
    const t = await setup(FULL);
    const r = await t.applyAll();
    const junk = t.tree().filter((f) => f.includes('.cinema-trash'));
    assert.equal(junk.length, 4);
    t.later(29 * 24 * 3600 * 1000);
    t.tidy.purge();
    assert.equal(t.tree().filter((f) => f.includes('.cinema-trash')).length, 4);
    const rest = t.tree().filter((f) => !f.includes('.cinema-trash'));
    t.later(2 * 24 * 3600 * 1000);
    t.tidy.purge();
    assert.deepEqual(t.tree(), rest);
    assert.equal(t.tidy.undo(r.runId), null);
});

test('routes are admin only', async () => {
    const t = await setup([]);
    const app = express();
    app.use(express.json());
    const { ctx } = fakeCtx({ id: 'tidy', app, db: t.db, services: { library: t.library, downloads: t.downloads }, login: { email: 'u@example.com', isAdmin: false } });
    register(ctx);
    const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    for (const [method, url] of [['GET', '/api/tidy/plan'], ['POST', '/api/tidy/apply'], ['GET', '/api/tidy/runs'], ['POST', '/api/tidy/runs/1/undo']]) {
        assert.equal((await fetch(`http://127.0.0.1:${server.address().port}${url}`, { method })).status, 403);
    }
    server.close();
});

test('names', () => {
    assert.equal(safeName('Mission: Impossible'), 'Mission - Impossible');
    assert.equal(safeName('3:10 to Yuma'), '3-10 to Yuma');
    assert.equal(safeName('../What?*'), '-What');
    assert.equal(qualityTag('Film.2160p.DV.HDR10+.REMUX.BluRay', '2160p', 'hevc'), ' (2160p DV HDR10+ Remux BluRay HEVC)');
    assert.equal(qualityTag('Film', null, null), '');
});

test('an episode with "Sample" in its title is not trashed, a release sample is', async () => {
    const dir = 'TV/Lost S03';
    const s = await setup([
        `${dir}/Lost (2004) - S03E01 - A Tale (1080p).mkv`,
        [`${dir}/Lost (2004) - S03E02 - The Sample (1080p).mkv`, 12],
        [`${dir}/Lost (2004) - S03E01 - sample.mkv`, 6],
        [`${dir}/Sample/sample.mkv`, 6],
    ]);
    const moves = (await s.tidy.plan()).units.flatMap((u) => u.moves);
    assert.deepEqual(moves.filter((m) => m.kind === 'junk').map((m) => path.relative(path.join(s.base, dir), m.from)).sort(),
        ['Lost (2004) - S03E01 - sample.mkv', 'Sample/sample.mkv']);
});
