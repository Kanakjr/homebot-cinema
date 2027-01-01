'use strict';
// Download records against what Transmission and the disk really hold: a record only ever points at its own torrent's file,
// vanished files read as "missing", and nothing but that file is ever deleted.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const DownloadsManager = require('../downloads_manager');
const SentinelDaemon = require('../sentinel');

// a shared /Movies and /TV with a fake Transmission holding `torrents`
function setup({ torrents = [], records = [] } = {}) {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dr-')));
    const movies = path.join(base, 'Movies');
    const tv = path.join(base, 'TV');
    fs.mkdirSync(movies);
    fs.mkdirSync(tv);
    Object.assign(process.env, { MEDIA_ROOTS: `${movies}:${tv}`, LIBRARY_MOVIES_DIR: movies, LIBRARY_TV_DIR: tv });
    const calls = [];
    const state = { torrents, down: false, addResults: [] };
    const manager = new DownloadsManager(path.join(base, 'data'));
    manager.transmission = {
        getTorrents: async () => { if (state.down) throw new Error('down'); return state.torrents; },
        addTorrent: async (a) => { calls.push(['add', a.filename]); return state.addResults.shift(); },
        removeTorrent: async (id, data) => { calls.push(['remove', id, data]); },
        stopTorrents: async (id) => { calls.push(['stop', id]); },
        startTorrents: async (id) => { calls.push(['start', id]); },
    };
    const remuxed = [];
    manager.remuxToFaststartMp4 = (p) => remuxed.push(p); // never spawn ffmpeg in tests
    const file = (rel, size = 4) => {
        const full = path.join(base, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, Buffer.alloc(size));
        return full;
    };
    const record = (id, over = {}) => {
        manager.downloads[id] = { id, torrentId: 1, hashString: id.replace('dl_', ''), mediaId: 'tt1000001', imdbId: 'tt1000001', title: id, status: 'completed', filePath: null, downloadDir: movies, ...over };
        return manager.downloads[id];
    };
    records.forEach((r) => record(...r));
    return { base, movies, tv, manager, state, calls, remuxed, file, record };
}

const torrent = (dir, names, over = {}) => ({
    id: 1, hashString: 'aaa', downloadDir: dir, percentDone: 1, status: 0,
    files: names.map((n) => (typeof n === 'string' ? { name: n, length: 10 } : n)), ...over,
});

test('a magnet with no file list yet, or a partial file, never adopts another video in the shared folder', async () => {
    for (const t of [(d) => torrent(d, [], { percentDone: 0, status: 4 }), (d) => torrent(d, ['New.mkv'], { percentDone: 0.3, status: 4 })]) {
        const s = setup();
        const other = s.file('Movies/Other.mp4', 50);
        s.file('Movies/New.mkv.part');
        s.state.torrents = [t(s.movies)];
        const rec = s.record('dl_aaa', { status: 'downloading' });
        await s.manager.listDownloads();
        assert.equal(rec.filePath, null);
        assert.equal(rec.status, 'downloading');
        await s.manager.actionDownload('dl_aaa', 'delete', true);
        assert.ok(fs.existsSync(other), 'cancel must not delete somebody else\'s movie');
    }
});

test('a stored path to another download\'s video is repaired, saved and not converted', async () => {
    const s = setup();
    const own = s.file('TV/Show/Season 01/E1.mkv', 20);
    const other = s.file('TV/Show/Season 01/E2.mkv', 30);
    s.state.torrents = [torrent(path.join(s.tv, 'Show/Season 01'), ['E1.mkv'])];
    const rec = s.record('dl_aaa', { filePath: other, downloadDir: path.join(s.tv, 'Show/Season 01') });
    await s.manager.listDownloads();
    assert.equal(rec.filePath, own);
    assert.equal(rec.status, 'completed');
    assert.equal(JSON.parse(fs.readFileSync(s.manager.downloadsFile)).dl_aaa.filePath, own);
    assert.deepEqual(s.remuxed, []);
});

test('the MP4 made from a torrent\'s MKV is its own, also once the MKV is gone', async () => {
    const s = setup();
    const mp4 = s.file('Movies/A.mp4');
    s.state.torrents = [torrent(s.movies, ['A.mkv'])];
    const rec = s.record('dl_aaa', { filePath: mp4 });
    const list = await s.manager.listDownloads();
    assert.equal(rec.filePath, mp4);
    assert.equal(list.completed.length, 1);
    await s.manager.actionDownload('dl_aaa', 'delete', true);
    assert.ok(!fs.existsSync(mp4), 'its own file is still removed by cancel');
});

test('files gone: missing, in neither running nor completed, and nothing treats it as present', async () => {
    const s = setup();
    s.state.torrents = [torrent(s.movies, ['Gone.mkv', 'Gone.nfo'])];
    s.file('Movies/Gone.nfo'); // leftovers do not make the video present
    s.record('dl_aaa');
    const list = await s.manager.listDownloads();
    assert.deepEqual([list.active.length, list.completed.length, list.missing.length], [0, 0, 1]);
    assert.deepEqual(await s.manager.checkMedia('tt1000001'), { downloaded: false });
    const sentinel = new SentinelDaemon(s.manager, path.join(s.base, 'data'));
    assert.equal(sentinel.isActive('tt1000001'), false);

    // a newer download of the same title is found past the stale record
    s.state.torrents.push(torrent(s.movies, ['Again.mkv'], { id: 2, hashString: 'bbb', percentDone: 0.5, status: 4 }));
    s.record('dl_bbb', { torrentId: 2, status: 'downloading' });
    assert.equal((await s.manager.checkMedia('tt1000001')).status, 'downloading');
    assert.equal(sentinel.isActive('tt1000001'), true);
});

test('a reused Transmission id does not bind a record to another torrent, or act on it', async () => {
    const s = setup();
    const theirs = s.file('Movies/Theirs.mp4');
    s.state.torrents = [torrent(s.movies, ['Theirs.mp4'], { id: 1, hashString: 'zzz' })];
    // the old record: saved to a show folder, but pointing at a file elsewhere
    const rec = s.record('dl_aaa', { torrentId: 1, filePath: theirs, downloadDir: path.join(s.tv, 'Show') });
    const list = await s.manager.listDownloads();
    assert.equal(rec.status, 'missing');
    assert.equal(rec.filePath, null);
    assert.equal(list.missing.length, 1);
    await s.manager.actionDownload('dl_aaa', 'delete', true);
    assert.deepEqual(s.calls, [['remove', 'aaa', true]]);
    assert.ok(fs.existsSync(theirs));
});

test('while Transmission is unreachable nothing changes its status', async () => {
    const s = setup();
    s.state.down = true;
    const rec = s.record('dl_aaa', { status: 'downloading' });
    const list = await s.manager.listDownloads();
    assert.equal(rec.status, 'downloading');
    assert.equal(list.active.length, 1);
});

test('adding a release again: a finished torrent with no data left is re-added, anything else is left alone', async () => {
    const magnet = 'magnet:?xt=urn:btih:aaa';
    const run = async (t) => {
        const s = setup();
        s.state.torrents = [t(s)];
        s.state.addResults = [{ id: 1, hashString: 'aaa', duplicate: true }, { id: 2, hashString: 'aaa' }];
        await s.manager.addDownload({ magnet, imdbId: 'tt1000001', title: 'A' });
        return s.calls;
    };
    // the old torrent is removed without its data, then added again
    assert.deepEqual(await run((s) => torrent(s.movies, ['A.mkv'])), [['add', magnet], ['remove', 'aaa', false], ['add', magnet]]);
    // still downloading, or the file is there: a plain duplicate
    assert.deepEqual(await run((s) => torrent(s.movies, ['A.mkv'], { percentDone: 0.4 })), [['add', magnet]]);
    assert.deepEqual(await run((s) => { s.file('Movies/A.mkv'); return torrent(s.movies, ['A.mkv']); }), [['add', magnet]]);
});

test('a conversion is skipped when it would leave the drive nearly full', () => {
    const s = setup();
    const mkv = s.file('Movies/A.mkv', 1000);
    delete s.manager.remuxToFaststartMp4; // the real one
    let started = 0;
    s.manager._remux = () => { started += 1; };
    s.manager.freeBytes = () => 5 * 1024 ** 3 + 999;
    s.manager.remuxToFaststartMp4(mkv);
    assert.equal(s.manager.remuxingJobs.size, 0);
    assert.equal(started, 0);
});

test('a requested download folder outside the media roots is not created', async () => {
    const { base, movies, manager, state } = setup();
    state.addResults = [{ id: 1, hashString: 'a' }, { id: 2, hashString: 'b' }];
    const outside = path.join(base, 'elsewhere', 'new');
    fs.symlinkSync(base, path.join(movies, 'link'));
    const bad = await manager.addDownload({ magnet: 'magnet:?a', downloadDir: outside });
    const linked = await manager.addDownload({ magnet: 'magnet:?b', downloadDir: path.join(movies, 'link', 'other') });
    assert.deepEqual([bad.downloadDir, linked.downloadDir], ['/downloads/complete', '/downloads/complete']);
    assert.equal(fs.existsSync(path.join(base, 'elsewhere')), false);
    assert.equal(fs.existsSync(path.join(base, 'other')), false);
    state.addResults = [{ id: 3, hashString: 'c' }];
    const inside = path.join(movies, 'staging', 'cinema');
    assert.equal((await manager.addDownload({ magnet: 'magnet:?c', downloadDir: inside })).downloadDir, inside);
    assert.ok(fs.existsSync(inside));
});
