'use strict';
// Plugin "offline" (server): video states for the Mac app, fetching titles to the server, subtitles to save.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const { fakeCtx } = require('../../../server/plugins/testing');
const { openDb } = require('../../../server/db');
const { QualityStore } = require('../../../server/grabber/store');
const { register, parseVideoId } = require('../server');
const S = require('../server/subs');

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'offline-')));
process.env.MEDIA_ROOTS = base; // isInsideRoots
const write = (p, data) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, data); return p; };

const good = { name: 'StreamAddon\n1080p', title: 'Movie.2026.1080p.WEB-DL.x264\n👤 300 💾 2.1 GB', infoHash: 'a'.repeat(40) };
const cam = { name: 'StreamAddon\n720p', title: 'Movie.2026.HDCAM.720p\n👤 900 💾 1 GB', infoHash: 'c'.repeat(40) };

test('video ids, language codes', () => {
    assert.deepEqual(parseVideoId('tt123:1:2'), { id: 'tt123:1:2', imdbId: 'tt123', season: 1, episode: 2 });
    assert.deepEqual(parseVideoId('tt123'), { id: 'tt123', imdbId: 'tt123', season: null, episode: null });
    for (const bad of ['tt123:1', 'x123', 'tt12a', '../tt1', 'tt1:1:2:3', '']) assert.equal(parseVideoId(bad), null, bad);
    assert.equal(S.normLang('en'), 'eng');
    assert.equal(S.normLang('ENG'), 'eng');
    assert.equal(S.normLang('en-US'), 'eng');
    assert.equal(S.normLang('ger'), 'deu');
    assert.equal(S.normLang('Hindi'), 'hin');
    assert.equal(S.normLang('pob'), 'por');
    assert.equal(S.normLang('x1'), null);
    assert.deepEqual(S.parseLangs('hin,en,eng,,zz9,fr,de,es'), ['hin', 'eng', 'fra', 'deu']);
    assert.deepEqual(S.parseLangs(['english']), ['eng']);
});

test('subtitle files that came with the release', () => {
    const movie = write(path.join(base, 'Movies', 'Film (2020)', 'Film.2020.1080p.mkv'), 'v');
    const dir = path.dirname(movie);
    write(path.join(dir, 'Film.2020.1080p.srt'), 's');
    write(path.join(dir, 'Film.2020.1080p.en.srt'), 's');
    write(path.join(dir, 'Film.2020.1080p.Hindi.forced.ass'), 's');
    write(path.join(dir, 'Other.en.srt'), 's'); // another video's
    write(path.join(dir, 'Subs', '2_English.srt'), 's'); // only video in the folder: belongs to it
    const got = S.sidecarsFor(movie).map((s) => [path.relative(dir, s.path), s.lang, s.forced]).sort();
    assert.deepEqual(got, [
        ['Film.2020.1080p.Hindi.forced.ass', 'hin', true],
        ['Film.2020.1080p.en.srt', 'eng', false],
        ['Film.2020.1080p.srt', null, false],
        [path.join('Subs', '2_English.srt'), 'eng', false],
    ]);
    // a season pack: Subs/<episode>/ is used, loose files in Subs/ are not (they could be any episode's)
    const ep = write(path.join(base, 'TV', 'Show S01', 'Show.S01E01.mkv'), 'v');
    write(path.join(base, 'TV', 'Show S01', 'Show.S01E02.mkv'), 'v');
    write(path.join(base, 'TV', 'Show S01', 'Subs', 'Show.S01E01', '3_Spanish.srt'), 's');
    write(path.join(base, 'TV', 'Show S01', 'Subs', 'loose.srt'), 's');
    assert.deepEqual(S.sidecarsFor(ep).map((s) => [path.basename(s.path), s.lang]), [['3_Spanish.srt', 'spa']]);
    assert.deepEqual(S.sidecarsFor(path.join(base, 'missing', 'x.mkv')), []);
});

test('OpenSubtitles hash, addon selection and request URL', () => {
    const z = write(path.join(base, 'hash', 'zero.bin'), Buffer.alloc(131072));
    assert.equal(S.osHash(z), '0000000000020000', 'size only when every word is zero');
    const one = Buffer.alloc(131072);
    one.writeBigUInt64LE(5n, 0);
    one.writeBigUInt64LE(0xFFFFFFFFFFFFFFFFn, 131064); // last word: wraps around 2^64
    assert.equal(S.osHash(write(path.join(base, 'hash', 'one.bin'), one)), (131072n + 5n - 1n).toString(16).padStart(16, '0'));
    assert.equal(S.osHash(write(path.join(base, 'hash', 'small.bin'), 'tiny')), null);
    assert.equal(S.osHash(path.join(base, 'hash', 'none.bin')), null);

    const addons = [
        { transportUrl: 'https://subs.example.com/manifest.json', manifest: { resources: ['subtitles'], types: ['movie', 'series'], idPrefixes: ['tt'] } },
        { transportUrl: 'https://multi.example.com/cfg/manifest.json', manifest: { resources: [{ name: 'stream' }, { name: 'subtitles', types: ['series'], idPrefixes: ['tt', 'kitsu'] }], types: ['movie', 'series'] } },
        { transportUrl: 'https://anime.example.com/manifest.json', manifest: { resources: ['subtitles'], types: ['series'], idPrefixes: ['kitsu'] } },
        { transportUrl: 'https://meta.example.com/manifest.json', manifest: { resources: ['meta'], types: ['movie'] } },
        { transportUrl: 'file:///etc/manifest.json', manifest: { resources: ['subtitles'], types: ['movie'] } },
    ];
    assert.deepEqual(S.subtitleAddons(addons, 'movie'), ['https://subs.example.com']);
    assert.deepEqual(S.subtitleAddons(addons, 'series'), ['https://subs.example.com', 'https://multi.example.com/cfg']);
    assert.equal(S.subtitlesUrl('https://subs.example.com', 'series', 'tt1:2:3', { hash: 'abc', size: 99, filename: 'A B.mkv' }),
        'https://subs.example.com/subtitles/series/tt1:2:3/videoHash=abc&videoSize=99&filename=A%20B.mkv.json');
    assert.equal(S.subtitlesUrl('https://s.example.com', 'movie', 'tt1', {}), 'https://s.example.com/subtitles/movie/tt1.json');
});

test('choosing: release file first, forced-only last, then the addons; one untagged release file', () => {
    const c = [
        { source: 'release', lang: 'hin', forced: true, src: 'file:h-forced' },
        { source: 'addon', lang: 'hin', src: 'url:h1' },
        { source: 'release', lang: 'eng', src: 'file:e' },
        { source: 'addon', lang: 'eng', src: 'url:e1' },
        { source: 'release', lang: null, src: 'file:und' },
        { source: 'addon', lang: 'spa', src: 'url:s1' },
    ];
    assert.deepEqual(S.choose(c, ['hin', 'eng', 'fra']).map((x) => x.src), ['url:h1', 'file:e', 'file:und']);
    assert.deepEqual(S.choose([{ source: 'release', lang: 'hin', forced: true, src: 'f' }], ['hin']).map((x) => x.src), ['f']);
    assert.match(S.keyOf(5, 'url:x'), /^[0-9a-f]{24}$/);
    assert.notEqual(S.keyOf(5, 'url:x'), S.keyOf(6, 'url:x'));
});

// ---------- routes ----------

function fakeLibrary() {
    const items = new Map();
    const files = new Map();
    const lib = {
        add(item, file) { items.set(item.id, item); files.set(file.id, { item, file }); return file; },
        findVideo(imdbId, season, episode) {
            for (const { item, file } of files.values()) {
                if (item.imdbId === imdbId && (season === null ? item.type === 'movie' : file.season === season && file.episode === episode)) return { item, file };
            }
            return null;
        },
        fileByPath(p) { for (const v of files.values()) if (v.file.path === p) return v; return null; },
        filePath(id) { return files.has(id) ? files.get(id).file.path : null; },
    };
    return lib;
}

async function boot({ streams = [good], profile = { id: 1, name: 'Owner', isKid: false }, addons = [], fetchImpl, downloadsManager } = {}) {
    const app = express();
    app.use(express.json());
    const db = openDb(':memory:', ':memory:');
    const quality = new QualityStore(db);
    const library = fakeLibrary();
    const added = [];
    const downloads = downloadsManager || {
        downloads: {},
        listDownloads: async () => null,
        addDownload: async (a) => { const rec = { id: `dl${added.length}`, status: 'downloading', progress: 0, addedAt: new Date().toISOString(), ...a }; added.push(a); downloads.downloads[rec.id] = rec; return rec; },
    };
    const asked = [];
    const sentinel = { streamAddonBase: () => 'https://streams.example.com', fetchStreams: async (type, id) => { asked.push([type, id]); return typeof streams === 'function' ? streams(id) : streams; } };
    const services = { library, downloads, sentinel, quality, probeMany: null, addons: () => addons, fetch: fetchImpl };
    const { ctx } = fakeCtx({ id: 'offline', app, services, profile, db });
    const api = register(ctx);
    const srv = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const call = async (method, url, body) => {
        const res = await fetch(`http://127.0.0.1:${srv.address().port}${url}`, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
        const buf = Buffer.from(await res.arrayBuffer());
        let json = null;
        try { json = JSON.parse(buf.toString('utf8')); } catch (_) { /* bytes */ }
        return { status: res.status, json, buf, cache: res.headers.get('cache-control') };
    };
    return { call, library, downloads, added, asked, api, db, close: () => srv.close() };
}

test('videos: in the library (by the download\'s own file, or by id), on the server, importing, nothing', async () => {
    const t = await boot();
    try {
        const movie = { id: 7, type: 'movie', title: 'Film', year: 2020, imdbId: 'tt100', matched: true, poster: 'https://img.example.com/p.jpg' };
        t.library.add(movie, { id: 70, size: 5000, name: 'Film.mkv', path: '/m/Film.mkv', resolution: '1080p', season: null, episode: null });
        // matched to the wrong title by its file name, but it is this download's file
        const other = { id: 8, type: 'series', title: 'Wrong Show', imdbId: 'tt999', matched: true };
        t.library.add(other, { id: 80, size: 40, name: 'Show.S01E02.mkv', path: '/t/Show.S01E02.mkv', season: 1, episode: 2 });
        t.downloads.downloads.a = { mediaId: 'tt200:1:2', status: 'completed', filePath: '/t/Show.S01E02.mkv', addedAt: '2026-01-01' };
        t.downloads.downloads.b = { mediaId: 'tt200:1:3', status: 'downloading', progress: 0.4, totalSize: 900, addedAt: '2026-01-01' };
        t.downloads.downloads.c = { mediaId: 'tt200:1:4', status: 'completed', filePath: __filename, addedAt: '2026-01-01' };
        t.downloads.downloads.d = { mediaId: 'tt200:1:5', status: 'completed', filePath: '/gone.mkv', addedAt: '2026-01-01' };
        const r = await t.call('GET', '/api/offline/videos?ids=tt100,tt200:1:2,tt200:1:3,tt200:1:4,tt200:1:5,bad,tt100');
        assert.equal(r.cache, 'private, no-store');
        const v = r.json.videos;
        assert.deepEqual(Object.keys(v), ['tt100', 'tt200:1:2', 'tt200:1:3', 'tt200:1:4', 'tt200:1:5']);
        assert.deepEqual(v.tt100, { state: 'library', entry: { fileId: 70, size: 5000, name: 'Film.mkv', title: 'Film', type: 'movie', libraryId: 7, year: 2020, imdbId: 'tt100', poster: 'https://img.example.com/p.jpg', resolution: '1080p' } });
        assert.equal(v['tt200:1:2'].state, 'library');
        assert.equal(v['tt200:1:2'].entry.fileId, 80);
        assert.deepEqual(v['tt200:1:3'], { state: 'server', status: 'downloading', progress: 0.4, size: 900 });
        assert.equal(v['tt200:1:4'].status, 'importing');
        assert.deepEqual(v['tt200:1:5'], { state: 'none' });
    } finally { t.close(); }
});

test('fetch: searches what the server lacks, once, with the quality profile; reports why when nothing fits', async () => {
    let open;
    const gate = new Promise((r) => { open = r; });
    const t = await boot({ streams: async (id) => { await gate; return id === 'tt300:1:3' ? [] : id === 'tt300:1:4' ? [cam] : [good]; } });
    try {
        t.library.add({ id: 9, type: 'series', title: 'Show', imdbId: 'tt300', matched: true }, { id: 91, size: 10, name: 'S01E01.mkv', path: '/t/s1e1.mkv', season: 1, episode: 1 });
        const body = { type: 'series', imdbId: 'tt300', title: 'Show', year: 2021, poster: 'javascript:x', episodes: [[1, 1], [1, 2], [1, 3], [1, 4], ['x', 2]] };
        const r = await t.call('POST', '/api/offline/fetch', body);
        assert.equal(r.status, 200);
        assert.equal(r.json.videos['tt300:1:1'].state, 'library');
        assert.equal(r.json.videos['tt300:1:2'].state, 'searching');
        assert.equal(Object.keys(r.json.videos).length, 4, 'the bad pair is dropped');
        // a second click while searching starts nothing new
        const again = await t.call('POST', '/api/offline/fetch', body);
        assert.equal(again.json.videos['tt300:1:3'].state, 'searching');
        open();
        await t.api.settle();
        assert.deepEqual(t.asked.map((a) => a[1]), ['tt300:1:2', 'tt300:1:3', 'tt300:1:4']);
        assert.equal(t.added.length, 1);
        assert.equal(t.added[0].mediaId, 'tt300:1:2');
        assert.equal(t.added[0].title, 'Show - S01E02');
        assert.equal(t.added[0].poster, null, 'only http(s) posters');
        const v = (await t.call('GET', '/api/offline/videos?ids=tt300:1:2,tt300:1:3,tt300:1:4')).json.videos;
        assert.equal(v['tt300:1:2'].state, 'server');
        assert.deepEqual(v['tt300:1:3'], { state: 'failed', error: 'No releases found for this yet' });
        assert.equal(v['tt300:1:4'].state, 'failed');
        assert.match(v['tt300:1:4'].error, /No release fits the quality profile/);
        // asking again retries a failed one
        await t.call('POST', '/api/offline/fetch', { type: 'series', imdbId: 'tt300', title: 'Show', episodes: [[1, 3]] });
        await t.api.settle();
        assert.equal(t.asked.filter((a) => a[1] === 'tt300:1:3').length, 2);
        // a movie
        await t.call('POST', '/api/offline/fetch', { type: 'movie', imdbId: 'tt400', title: 'Film', year: 2020 });
        await t.api.settle();
        assert.equal(t.added[1].mediaId, 'tt400');
        assert.equal(t.added[1].title, 'Film');
        assert.equal(t.added[1].showTitle, undefined);
        assert.equal((await t.call('POST', '/api/offline/fetch', { type: 'movie', imdbId: 'nope' })).status, 400);
        assert.equal((await t.call('POST', '/api/offline/fetch', { type: 'series', imdbId: 'tt1', episodes: [] })).status, 400);
    } finally { t.close(); }
});

test('an object where a string is expected is a 500, not an unhandled rejection that stops the server', async () => {
    const t = await boot();
    try {
        const odd = { toString: 1 };
        assert.equal((await t.call('GET', '/api/offline/videos?ids[toString]=1')).status, 500);
        assert.equal((await t.call('POST', '/api/offline/fetch', { type: 'movie', imdbId: odd })).status, 500);
        assert.equal((await t.call('GET', '/api/offline/subtitles/55?langs[toString]=1')).status, 500);
        assert.equal((await t.call('GET', `/api/offline/subtitles/55/${'0'.repeat(24)}?langs[toString]=1`)).status, 500);
        assert.equal((await t.call('GET', '/api/offline/videos?ids=tt100')).status, 200);
    } finally { t.close(); }
});

test('fetch: kids profiles cannot', async () => {
    const t = await boot({ profile: { id: 2, name: 'Kid', is_kid: 1 } });
    try {
        assert.equal((await t.call('POST', '/api/offline/fetch', { type: 'movie', imdbId: 'tt1' })).status, 403);
    } finally { t.close(); }
});

test('subtitles: release files and addon answers (asked with the file hash), served by key only', async () => {
    const video = write(path.join(base, 'Movies', 'Sub Test (2021)', 'Sub.Test.2021.mkv'), Buffer.alloc(200000, 3));
    write(path.join(base, 'Movies', 'Sub Test (2021)', 'Sub.Test.2021.en.srt'), '1\n00:00:01,000 --> 00:00:02,000\nhello\n');
    const asked = [];
    const fetchImpl = async (url) => {
        asked.push(url);
        if (url.startsWith('https://subs.example.com/subtitles/')) {
            return new Response(JSON.stringify({ subtitles: [
                { id: 1, url: 'https://dl.example.com/hi.srt', lang: 'hin' },
                { id: 2, url: 'https://dl.example.com/en.srt', lang: 'eng' },
                { id: 3, url: 'ftp://dl.example.com/x.srt', lang: 'hin' },
            ] }));
        }
        if (url === 'https://dl.example.com/hi.srt') return new Response('WEBVTT\n\n00:01.000 --> 00:02.000\nnamaste\n');
        return new Response('nope', { status: 404 });
    };
    const addons = [{ transportUrl: 'https://subs.example.com/manifest.json', manifest: { resources: ['subtitles'], types: ['movie'], idPrefixes: ['tt'] } }];
    const t = await boot({ addons, fetchImpl });
    try {
        t.library.add({ id: 5, type: 'movie', title: 'Sub Test', imdbId: 'tt555', matched: true }, { id: 55, size: 200000, name: path.basename(video), path: video });
        t.library.add({ id: 6, type: 'movie', title: 'Elsewhere', imdbId: 'tt666', matched: true }, { id: 66, size: 1, name: 'x.mkv', path: '/etc/hosts' });
        const r = await t.call('GET', '/api/offline/subtitles/55?langs=hin,eng');
        assert.equal(r.cache, 'private, no-store');
        assert.deepEqual(r.json.subtitles.map((s) => [s.lang, s.source]), [['hin', 'addon'], ['eng', 'release']]);
        assert.ok(r.json.subtitles.every((s) => /^[0-9a-f]{24}$/.test(s.key) && !('src' in s)), 'no paths or URLs leave the server');
        assert.match(asked[0], /^https:\/\/subs\.example\.com\/subtitles\/movie\/tt555\/videoHash=[0-9a-f]{16}&videoSize=200000&filename=Sub\.Test\.2021\.mkv\.json$/);
        const [hin, eng] = r.json.subtitles;
        assert.match((await t.call('GET', `/api/offline/subtitles/55/${hin.key}?langs=hin,eng`)).buf.toString(), /^WEBVTT/);
        assert.match((await t.call('GET', `/api/offline/subtitles/55/${eng.key}?langs=hin,eng`)).buf.toString(), /hello/);
        assert.equal((await t.call('GET', `/api/offline/subtitles/55/${'0'.repeat(24)}?langs=hin`)).status, 404);
        assert.equal((await t.call('GET', '/api/offline/subtitles/66?langs=eng')).status, 404, 'files outside the media roots');
        assert.equal((await t.call('GET', '/api/offline/subtitles/999?langs=eng')).status, 404);
        // no languages: only the release's own untagged file would be offered (none here)
        assert.deepEqual((await t.call('GET', '/api/offline/subtitles/55')).json.subtitles, []);
    } finally { t.close(); }
});

test('the whole way with real download records: two episodes in one season pack, then the library, then gone', async () => {
    const DownloadsManager = require('../../../server/downloads_manager');
    const tv = path.join(base, 'life-tv');
    fs.mkdirSync(tv, { recursive: true });
    const saved = { tv: process.env.LIBRARY_TV_DIR, movies: process.env.LIBRARY_MOVIES_DIR };
    process.env.LIBRARY_TV_DIR = tv;
    process.env.LIBRARY_MOVIES_DIR = path.join(base, 'life-movies');
    const dm = new DownloadsManager(path.join(base, 'life-data'));
    // Transmission: adding a torrent it already has answers with that torrent (torrent-duplicate)
    const torrents = new Map();
    dm.transmission = {
        addTorrent: async ({ filename, downloadDir }) => {
            const hashString = /btih:([0-9a-f]{40})/i.exec(filename)[1].toLowerCase();
            if (!torrents.has(hashString)) torrents.set(hashString, { id: torrents.size + 1, hashString, name: 'Show.S01', downloadDir, percentDone: 0, status: 4, files: [], totalSize: 3000 });
            const t = torrents.get(hashString);
            return { id: t.id, hashString, name: t.name };
        },
        getTorrents: async () => [...torrents.values()],
    };
    const pack = { name: 'StreamAddon\n1080p', title: 'Show.S01.1080p.WEB-DL.x264\n👤 300 💾 1.1 GB', infoHash: 'b'.repeat(40) };
    const t = await boot({ streams: [pack], downloadsManager: dm });
    const ids = 'tt500:1:1,tt500:1:2';
    try {
        const r = await t.call('POST', '/api/offline/fetch', { type: 'series', imdbId: 'tt500', title: 'Show', episodes: [[1, 1], [1, 2]] });
        assert.equal(r.status, 200);
        await t.api.settle();
        // one torrent, one record, carrying the last episode's id
        const recs = Object.values(dm.downloads);
        assert.equal(recs.length, 1);
        assert.equal(recs[0].mediaId, 'tt500:1:2');
        let v = (await t.call('GET', `/api/offline/videos?ids=${ids}`)).json.videos;
        assert.equal(v['tt500:1:1'].state, 'server', 'the first episode is found through the plugin\'s own record of the grab');
        assert.equal(v['tt500:1:2'].state, 'server');
        torrents.get('b'.repeat(40)).percentDone = 0.5;
        v = (await t.call('GET', `/api/offline/videos?ids=${ids}`)).json.videos;
        assert.equal(v['tt500:1:1'].progress, 0.5);
        // finished: the record names the pack's largest file (episode 2)
        const dir = recs[0].downloadDir;
        const e1 = write(path.join(dir, 'Show.S01E01.mp4'), Buffer.alloc(100));
        const e2 = write(path.join(dir, 'Show.S01E02.mp4'), Buffer.alloc(200));
        Object.assign(torrents.get('b'.repeat(40)), { percentDone: 1, status: 6, files: [{ name: 'Show.S01E01.mp4', length: 100 }, { name: 'Show.S01E02.mp4', length: 200 }] });
        v = (await t.call('GET', `/api/offline/videos?ids=${ids}`)).json.videos;
        assert.equal(dm.downloads[recs[0].id].filePath, e2);
        assert.deepEqual([v['tt500:1:1'].status, v['tt500:1:2'].status], ['importing', 'importing'], 'until the library has scanned them');
        const show = { id: 50, type: 'series', title: 'Show', imdbId: 'tt500', matched: true };
        t.library.add(show, { id: 501, size: 100, name: 'Show.S01E01.mp4', path: e1, season: 1, episode: 1 });
        t.library.add(show, { id: 502, size: 200, name: 'Show.S01E02.mp4', path: e2, season: 1, episode: 2 });
        v = (await t.call('GET', `/api/offline/videos?ids=${ids}`)).json.videos;
        assert.equal(v['tt500:1:1'].entry.fileId, 501, 'its own episode, not the pack file the record names');
        assert.equal(v['tt500:1:2'].entry.fileId, 502);
        // removed from Transmission and from disk ('missing'), and not in the library any more: nothing on the server
        torrents.clear();
        fs.rmSync(dir, { recursive: true, force: true });
        const empty = fakeLibrary();
        t.library.findVideo = empty.findVideo;
        t.library.fileByPath = empty.fileByPath;
        v = (await t.call('GET', `/api/offline/videos?ids=${ids}`)).json.videos;
        assert.equal(dm.downloads[recs[0].id].status, 'missing');
        assert.deepEqual([v['tt500:1:1'].state, v['tt500:1:2'].state], ['none', 'none']);
    } finally {
        t.close();
        process.env.LIBRARY_TV_DIR = saved.tv;
        process.env.LIBRARY_MOVIES_DIR = saved.movies;
        if (saved.tv === undefined) delete process.env.LIBRARY_TV_DIR;
        if (saved.movies === undefined) delete process.env.LIBRARY_MOVIES_DIR;
    }
});

test('progress: merges newer offline progress into profile blobs, ignores stale/invalid, blocks kids', async () => {
    const t = await boot();
    const tKid = await boot({ profile: { id: 2, name: 'Kid', is_kid: 1 } });
    t.db.raw.prepare('INSERT INTO profiles (id, name, created_at) VALUES (1, ?, ?)').run('Owner', new Date().toISOString());
    try {
        assert.equal((await tKid.call('POST', '/api/offline/progress', { items: [] })).status, 403);
        assert.equal((await t.call('POST', '/api/offline/progress', { items: 'bad' })).status, 400);

        const newer = Date.parse('2026-12-20T12:00:00Z');
        const older = Date.parse('2026-12-19T12:00:00Z');
        const r1 = await t.call('POST', '/api/offline/progress', {
            items: [
                { videoId: 'tt1234567:1:2', title: 'Test Show', position: 600, duration: 1800, watched: false, at: newer },
                { videoId: 'bad-id', position: 10, duration: 100, at: newer },
                { videoId: 'tt9999999', title: 'Done Movie', position: 950, duration: 1000, watched: false, at: newer },
            ],
        });
        assert.equal(r1.status, 200);
        assert.equal(r1.cache, 'private, no-store');
        assert.equal(r1.json.updated, 2);

        const row = t.db.raw.prepare('SELECT json FROM profile_blobs WHERE profile_id = 1 AND key = ?').get('library_recent');
        const blob = JSON.parse(row.json);
        assert.equal(blob.items.tt1234567.state.video_id, 'tt1234567:1:2');
        assert.equal(blob.items.tt1234567.state.timeOffset, 600000);
        assert.equal(blob.items.tt1234567.state.duration, 1800000);
        assert.equal(blob.items.tt1234567.state.flaggedWatched, 0);
        assert.equal(blob.items.tt9999999.state.flaggedWatched, 1);
        assert.equal(blob.items.tt9999999.state.timesWatched, 1);

        // Stale update must not overwrite newer progress.
        const r2 = await t.call('POST', '/api/offline/progress', {
            items: [{ videoId: 'tt1234567:1:1', position: 10, duration: 1800, watched: false, at: older }],
        });
        assert.equal(r2.json.updated, 0);
        const after = JSON.parse(t.db.raw.prepare('SELECT json FROM profile_blobs WHERE profile_id = 1 AND key = ?').get('library_recent').json);
        assert.equal(after.items.tt1234567.state.video_id, 'tt1234567:1:2');
        assert.equal(after.items.tt1234567.state.timeOffset, 600000);
    } finally {
        t.close();
        tKid.close();
    }
});
