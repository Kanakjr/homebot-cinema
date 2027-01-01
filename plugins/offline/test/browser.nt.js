'use strict';
// Plugin "offline" (server): copies a web browser can play and keep (server/browser.js and its routes).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const express = require('express');
const { fakeCtx } = require('../../../server/plugins/testing');
const { openDb } = require('../../../server/db');
const { QualityStore } = require('../../../server/grabber/store');
const DownloadsManager = require('../../../server/downloads_manager');
const { register } = require('../server');
const B = require('../server/browser');

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'offline-browser-')));
process.env.MEDIA_ROOTS = base;
const write = (p, data) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, data); return p; };

const probeJson = (over = {}) => ({
    format: { duration: '100.5' },
    streams: [
        { index: 0, codec_type: 'video', codec_name: 'hevc', codec_tag_string: '[0][0][0][0]', profile: 'Main 10', level: 150, pix_fmt: 'yuv420p10le' },
        { index: 1, codec_type: 'audio', codec_name: 'eac3', channels: 6, tags: { language: 'hin' } },
        { index: 2, codec_type: 'audio', codec_name: 'aac', channels: 2, tags: { language: 'eng' } },
        { index: 3, codec_type: 'subtitle', codec_name: 'subrip', tags: { language: 'eng', title: 'English' } },
        { index: 4, codec_type: 'subtitle', codec_name: 'hdmv_pgs_subtitle', tags: { language: 'eng' } },
        { index: 5, codec_type: 'subtitle', codec_name: 'ass', tags: { language: 'und' }, disposition: { forced: 1 } },
        { index: 6, codec_type: 'video', codec_name: 'mjpeg', disposition: { attached_pic: 1 } },
        ...(over.streams || []),
    ],
});

test('probe results, codec strings, what browsers get', () => {
    const info = B.parseProbe(probeJson());
    assert.equal(info.duration, 100.5);
    assert.deepEqual(info.video, { codec: 'hevc', tag: '[0][0][0][0]', profile: 'Main 10', level: 150, pixFmt: 'yuv420p10le' });
    assert.deepEqual(info.audio.map((a) => [a.index, a.codec, a.lang]), [[1, 'eac3', 'hin'], [2, 'aac', 'eng']]);
    assert.deepEqual(info.subs.map((s) => [s.index, s.lang, s.text, s.forced]), [[3, 'eng', true, false], [4, 'eng', false, false], [5, null, true, true]]);
    assert.deepEqual(B.subsToExtract(info).map((s) => s.index), [3, 5], 'text tracks only, the tagged ones first');
    assert.equal(B.browserReady(info), false, 'HEVC without hvc1, E-AC3 audio');

    const twin = { duration: 1, video: { codec: 'hevc', tag: 'hvc1', profile: 'Main 10', level: 150, pixFmt: 'yuv420p10le' }, audio: [{ codec: 'aac' }], subs: [] };
    assert.equal(B.browserReady(twin), true);
    assert.equal(B.mimeOf(twin), 'video/mp4; codecs="hvc1.2.4.L150.B0, mp4a.40.2"');
    assert.equal(B.browserReady({ ...twin, video: { ...twin.video, tag: 'hev1' } }), false);
    assert.equal(B.mimeOf({ ...twin, video: { ...twin.video, tag: 'hev1' } }), 'video/mp4; codecs="hev1.2.4.L150.B0, mp4a.40.2"');
    assert.equal(B.browserReady({ ...twin, audio: [] }), true, 'no audio is fine');
    assert.equal(B.browserReady({ ...twin, video: { codec: 'mpeg4' } }), false);
    assert.equal(B.mimeOf({ video: { codec: 'h264', profile: 'High', level: 41, pixFmt: 'yuv420p' }, audio: [{ codec: 'aac' }] }), 'video/mp4; codecs="avc1.640029, mp4a.40.2"');
    assert.equal(B.mimeOf({ video: { codec: 'av1', profile: 'Main', level: 8, pixFmt: 'yuv420p10le' }, audio: [{ codec: 'eac3' }] }), 'video/mp4; codecs="av01.0.08M.10, ec-3"');

    assert.equal(B.targetFor('/m/A.mkv'), '/m/A.mp4');
    assert.equal(B.targetFor('/m/A.AVI'), '/m/A.mp4');
    assert.equal(B.targetFor('/m/A.mp4'), '/m/A.mp4', 'an MP4 is sent as it is');
    assert.equal(B.targetFor('/m/A.ts'), null);

    const args = B.ffmpegArgs('/m/A.mkv', info, '/m/A.mp4.offline-tmp', [{ index: 3, out: '/d/0.vtt' }]);
    const at = (flag, from = 0) => args.indexOf(flag, from);
    assert.deepEqual(args.slice(at('-tag:v'), at('-tag:v') + 2), ['-tag:v', 'hvc1']);
    assert.deepEqual(args.slice(at('-c:a'), at('-c:a') + 2), ['-c:a', 'aac'], 'E-AC3 becomes AAC');
    assert.ok(at('/m/A.mp4.offline-tmp') > at('+faststart'));
    assert.deepEqual(args.slice(args.length - 8), ['/m/A.mp4.offline-tmp', '-map', '0:3', '-c:s', 'webvtt', '-f', 'webvtt', '/d/0.vtt']);
    const aac = B.ffmpegArgs('/m/A.mkv', { ...info, video: { codec: 'h264' }, audio: [{ codec: 'aac' }] }, '/t', []);
    assert.equal(aac.indexOf('-tag:v'), -1, 'only HEVC is re-tagged');
    assert.deepEqual(aac.slice(aac.indexOf('-c:a'), aac.indexOf('-c:a') + 2), ['-c:a', 'copy']);
    assert.equal(B.ffmpegArgs('/m/A.mp4', info, null, [{ index: 3, out: '/d/0.vtt' }]).includes('-movflags'), false, 'subtitles only');
});

test('the web player\'s own remux tags HEVC hvc1 too', () => {
    const hevc = DownloadsManager.remuxArgs('/m/A.mkv', '/m/A.mp4.tmp.mp4', 'hevc');
    assert.deepEqual(hevc.slice(hevc.indexOf('-tag:v'), hevc.indexOf('-tag:v') + 2), ['-tag:v', 'hvc1']);
    assert.equal(DownloadsManager.remuxArgs('/m/A.mkv', '/t', 'h264').indexOf('-tag:v'), -1);
    assert.equal(DownloadsManager.remuxArgs('/m/A.mkv', '/t', '').at(-1), '/t');
});

// ---------- routes ----------

function fakeLibrary() {
    const files = new Map();
    return {
        add(item, file) { files.set(file.id, { item, file }); return file; },
        findVideo: () => null,
        fileByPath(p) { for (const v of files.values()) if (v.file.path === p) return v; return null; },
        filePath(id) { return files.has(id) ? files.get(id).file.path : null; },
    };
}

async function boot({ ffprobe, ffmpeg, downloads = { downloads: {}, listDownloads: async () => null } } = {}) {
    const app = express();
    app.use(express.json());
    const db = openDb(':memory:', ':memory:');
    const library = fakeLibrary();
    const services = { library, downloads, sentinel: {}, quality: new QualityStore(db), probeMany: null, addons: () => [], ffprobe, ffmpeg };
    const { ctx, dataPath } = fakeCtx({ id: 'offline', app, services, db });
    const api = register(ctx);
    const srv = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const call = async (method, url, headers = {}) => {
        const res = await fetch(`http://127.0.0.1:${srv.address().port}${url}`, { method, headers });
        const buf = Buffer.from(await res.arrayBuffer());
        let json = null;
        try { json = JSON.parse(buf.toString('utf8')); } catch (_) { /* bytes */ }
        return { status: res.status, json, buf, h: (k) => res.headers.get(k) };
    };
    return { call, library, api, db, dataPath, close: () => { api.stop(); srv.close(); } };
}

test('an MKV: the copy is made once, then served with Range and If-Range; embedded subtitles come with it', async () => {
    const dir = path.join(base, 'Movies', 'Film (2020)');
    const mkv = write(path.join(dir, 'Film.2020.mkv'), 'matroska');
    const probes = new Map([[mkv, B.parseProbe(probeJson())]]);
    let open;
    const gate = new Promise((r) => { open = r; });
    const runs = [];
    const ffprobe = async (f) => { if (!probes.has(f)) throw new Error('no'); return probes.get(f); };
    const ffmpeg = async (args, duration, onProgress) => {
        runs.push(args);
        onProgress(0.5);
        await gate;
        const twin = args[args.indexOf('+faststart') + 3];
        fs.writeFileSync(twin, Buffer.from('0123456789abcdefghij'));
        probes.set(twin.replace('.offline-tmp', ''), { duration, video: { codec: 'hevc', tag: 'hvc1', profile: 'Main 10', level: 150, pixFmt: 'yuv420p10le' }, audio: [{ codec: 'aac' }], subs: [] });
        args.forEach((a, i) => { if (a === 'webvtt' && args[i - 1] === '-f') fs.writeFileSync(args[i + 1], 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHello there\n'); });
    };
    const t = await boot({ ffprobe, ffmpeg });
    try {
        t.library.add({ id: 1, type: 'movie', title: 'Film', imdbId: 'tt1', matched: true }, { id: 10, path: mkv, size: 8, name: 'Film.2020.mkv' });
        assert.equal((await t.call('POST', '/api/offline/browser/99')).status, 404);
        const first = await t.call('POST', '/api/offline/browser/10');
        assert.equal(first.h('cache-control'), 'private, no-store');
        assert.equal(first.json.state, 'preparing');
        await new Promise((r) => setImmediate(r));
        const mid = await t.call('POST', '/api/offline/browser/10');
        assert.deepEqual(mid.json, { state: 'preparing', progress: 0.5, queued: false });
        assert.equal((await t.call('GET', '/api/offline/browser/10/file')).status, 404, 'nothing to send yet');
        open();
        await t.api.copies.settle();
        assert.equal(runs.length, 1, 'one pass');
        const ready = await t.call('POST', '/api/offline/browser/10');
        assert.equal(ready.json.state, 'ready');
        assert.equal(ready.json.size, 20);
        assert.equal(ready.json.subtitles, 2, 'both text tracks extracted');
        assert.equal(ready.json.mime, 'video/mp4; codecs="hvc1.2.4.L150.B0, mp4a.40.2"');
        assert.ok(fs.existsSync(path.join(dir, 'Film.2020.mp4')), 'the twin sits beside the original');
        assert.equal(t.db.raw.prepare('SELECT COUNT(*) n FROM offline_twins').get().n, 1);
        await t.call('POST', '/api/offline/browser/10');
        assert.equal(runs.length, 1, 'asking again makes nothing new');

        const full = await t.call('GET', '/api/offline/browser/10/file');
        assert.equal(full.status, 200);
        assert.equal(full.buf.toString(), '0123456789abcdefghij');
        assert.equal(full.h('content-type'), 'video/mp4');
        assert.equal(full.h('cache-control'), 'private, no-store');
        assert.equal(full.h('etag'), ready.json.etag);
        const part = await t.call('GET', '/api/offline/browser/10/file', { range: 'bytes=5-', 'if-range': ready.json.etag });
        assert.equal(part.status, 206);
        assert.equal(part.buf.toString(), '56789abcdefghij');
        assert.equal(part.h('content-range'), 'bytes 5-19/20');
        assert.equal((await t.call('GET', '/api/offline/browser/10/file', { range: 'bytes=-4' })).buf.toString(), 'ghij');
        const changed = await t.call('GET', '/api/offline/browser/10/file', { range: 'bytes=5-', 'if-range': '"old"' });
        assert.equal(changed.status, 200, 'a changed file is sent whole');
        assert.equal(changed.buf.length, 20);
        assert.equal((await t.call('GET', '/api/offline/browser/10/file', { range: 'bytes=20-' })).status, 416);
        const head = await t.call('HEAD', '/api/offline/browser/10/file');
        assert.equal(head.h('content-length'), '20');

        // subtitles: the extracted tracks only when asked for (the Mac app reads them from the file itself)
        assert.deepEqual((await t.call('GET', '/api/offline/subtitles/10?langs=eng')).json.subtitles, []);
        const subs = (await t.call('GET', '/api/offline/subtitles/10?langs=eng&embedded=1')).json.subtitles;
        assert.deepEqual(subs.map((s) => [s.lang, s.source]), [['eng', 'release']], 'the untagged track is forced-only: left out');
        const vtt = await t.call('GET', `/api/offline/subtitles/10/${subs[0].key}?langs=eng&embedded=1`);
        assert.match(vtt.buf.toString(), /^WEBVTT/);
        assert.equal((await t.call('GET', `/api/offline/subtitles/10/${subs[0].key}?langs=eng`)).status, 404);
    } finally { t.close(); }
});

test('an MP4 is sent as it is; a twin tagged hev1 is made again; unplayable video and failures are reported', async () => {
    const dir = path.join(base, 'TV', 'Show');
    const mp4 = write(path.join(dir, 'Show.S01E01.mp4'), 'mp4-bytes');
    const mkv = write(path.join(dir, 'Show.S01E02.mkv'), 'mkv');
    const oldTwin = write(path.join(dir, 'Show.S01E02.mp4'), 'old twin');
    const avi = write(path.join(dir, 'Show.S01E03.avi'), 'avi');
    const bad = write(path.join(dir, 'Show.S01E04.mkv'), 'mkv');
    const hev1 = { duration: 10, video: { codec: 'hevc', tag: 'hev1', profile: 'Main', level: 120, pixFmt: 'yuv420p' }, audio: [{ codec: 'aac' }], subs: [] };
    const probes = new Map([
        [mp4, hev1], [mkv, { ...hev1, video: { ...hev1.video, tag: '' } }], [oldTwin, hev1],
        [avi, { duration: 10, video: { codec: 'mpeg4' }, audio: [], subs: [] }],
        [bad, { ...hev1, video: { ...hev1.video, tag: '' } }],
    ]);
    const runs = [];
    const t = await boot({
        ffprobe: async (f) => probes.get(f),
        ffmpeg: async (args) => {
            runs.push(args);
            if (args.includes(bad)) throw new Error('ffmpeg exited 1: Invalid data found');
            const twin = args[args.indexOf('+faststart') + 3];
            fs.writeFileSync(twin, 'new twin');
            probes.set(twin.replace('.offline-tmp', ''), { ...hev1, video: { ...hev1.video, tag: 'hvc1' } });
        },
    });
    try {
        const show = { id: 2, type: 'series', title: 'Show' };
        [[20, mp4], [21, mkv], [22, avi], [23, bad]].forEach(([id, p]) => t.library.add(show, { id, path: p, size: 1 }));
        await t.call('POST', '/api/offline/browser/20');
        await t.api.copies.settle();
        const asIs = await t.call('POST', '/api/offline/browser/20');
        assert.equal(asIs.json.state, 'ready');
        assert.match(asIs.json.mime, /hev1/, 'the browser decides whether it plays hev1');
        assert.equal(runs.length, 0, 'no subtitles in it: ffmpeg not needed');
        assert.equal((await t.call('GET', '/api/offline/browser/20/file')).buf.toString(), 'mp4-bytes');

        await t.call('POST', '/api/offline/browser/21');
        await t.api.copies.settle();
        assert.equal(fs.readFileSync(oldTwin, 'utf8'), 'new twin', 'the hev1 twin is replaced');
        assert.equal(t.db.raw.prepare('SELECT COUNT(*) n FROM offline_twins').get().n, 0, 'a twin core made stays core\'s (never swept)');
        assert.equal((await t.call('POST', '/api/offline/browser/21')).json.state, 'ready');

        await t.call('POST', '/api/offline/browser/22');
        await t.api.copies.settle();
        assert.match((await t.call('POST', '/api/offline/browser/22')).json.error, /can't play this video format \(mpeg4\)/);

        await t.call('POST', '/api/offline/browser/23');
        await t.api.copies.settle();
        const failed = (await t.call('POST', '/api/offline/browser/23')).json;
        assert.equal(failed.state, 'failed');
        assert.match(failed.error, /Invalid data/);
        assert.equal(fs.existsSync(`${bad.replace('.mkv', '.mp4')}.offline-tmp`), false, 'no half-written twin left');
        assert.equal(fs.existsSync(bad.replace('.mkv', '.mp4')), false);
    } finally { t.close(); }
});

test('the web player\'s remux of the same file is waited for', async () => {
    const mkv = write(path.join(base, 'Movies', 'Busy', 'Busy.mkv'), 'x');
    const downloads = { downloads: {}, listDownloads: async () => null, remuxingJobs: new Set([mkv]) };
    let ran = 0;
    const t = await boot({ downloads, ffprobe: async () => ({ duration: 1, video: { codec: 'h264' }, audio: [], subs: [] }), ffmpeg: async () => { ran += 1; } });
    try {
        t.library.add({ id: 3, type: 'movie', title: 'Busy' }, { id: 30, path: mkv, size: 1 });
        assert.deepEqual((await t.call('POST', '/api/offline/browser/30')).json, { state: 'preparing', progress: 0 });
        await t.api.copies.settle();
        assert.equal(ran, 0);
    } finally { t.close(); }
});

test('sweep: twins nobody downloaded for a week go, never an MP4 without its original', async () => {
    const t = await boot();
    try {
        const dir = path.join(base, 'Movies', 'Sweep');
        write(path.join(dir, 'Old.mkv'), 'x');
        const oldTwin = write(path.join(dir, 'Old.mp4'), 'x');
        const lonely = write(path.join(dir, 'Lonely.mp4'), 'x'); // its original is gone: it may be the only copy now
        write(path.join(dir, 'Fresh.mkv'), 'x');
        const fresh = write(path.join(dir, 'Fresh.mp4'), 'x');
        const ins = t.db.raw.prepare('INSERT INTO offline_twins (path, made_at, used_at) VALUES (?, ?, ?)');
        const now = Date.now();
        ins.run(oldTwin, 0, now - B.TWIN_KEEP_MS - 1000);
        ins.run(lonely, 0, now - B.TWIN_KEEP_MS - 1000);
        ins.run(fresh, 0, now - 1000);
        assert.equal(t.api.copies.sweep(now), 1);
        assert.equal(fs.existsSync(oldTwin), false);
        assert.equal(fs.existsSync(lonely), true);
        assert.equal(fs.existsSync(fresh), true);
        assert.deepEqual(t.db.raw.prepare('SELECT path FROM offline_twins').all().map((r) => r.path), [fresh]);
    } finally { t.close(); }
});

// real ffmpeg, when this machine has it with libx265: a 10-bit HEVC MKV with E-AC3 audio and an embedded SRT
const hasFfmpeg = (() => {
    try { return /libx265/.test(execFileSync('ffmpeg', ['-hide_banner', '-encoders'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString()); } catch (_) { return false; }
})();

test('real ffmpeg: the twin plays in browsers (hvc1, AAC) and the subtitles come out as WebVTT', { skip: !hasFfmpeg && 'no ffmpeg with libx265' }, async () => {
    const dir = path.join(base, 'Movies', 'Real (2021)');
    fs.mkdirSync(dir, { recursive: true });
    const srt = write(path.join(base, 'real.srt'), '1\n00:00:00,500 --> 00:00:01,500\nHello <i>there</i>\n\n2\n00:00:01,600 --> 00:00:02,400\nSecond line\n');
    const mkv = path.join(dir, 'Real.2021.mkv');
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=3',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-i', srt, '-map', '0', '-map', '1', '-map', '2',
        '-c:v', 'libx265', '-pix_fmt', 'yuv420p10le', '-x265-params', 'log-level=error', '-c:a', 'eac3', '-c:s', 'srt',
        '-metadata:s:s:0', 'language=eng', mkv]);
    const t = await boot();
    try {
        t.library.add({ id: 4, type: 'movie', title: 'Real', imdbId: 'tt4', matched: true }, { id: 40, path: mkv, size: 1 });
        await t.call('POST', '/api/offline/browser/40');
        await t.api.copies.settle();
        const r = (await t.call('POST', '/api/offline/browser/40')).json;
        assert.equal(r.state, 'ready', JSON.stringify(r));
        assert.match(r.mime, /^video\/mp4; codecs="hvc1\.2\.4\.L\d+\.B0, mp4a\.40\.2"$/);
        const twin = path.join(dir, 'Real.2021.mp4');
        const info = B.parseProbe(JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', twin]).toString()));
        assert.equal(info.video.tag, 'hvc1');
        assert.deepEqual(info.audio.map((a) => [a.codec, a.channels]), [['aac', 2]]);
        assert.equal(info.subs.length, 0);
        const head = fs.readFileSync(twin).subarray(0, 4096).toString('latin1');
        assert.ok(head.includes('moov') && (!head.includes('mdat') || head.indexOf('moov') < head.indexOf('mdat')), 'faststart: moov before mdat');
        const subs = (await t.call('GET', '/api/offline/subtitles/40?langs=eng&embedded=1')).json.subtitles;
        assert.equal(subs.length, 1);
        const vtt = (await t.call('GET', `/api/offline/subtitles/40/${subs[0].key}?langs=eng&embedded=1`)).buf.toString();
        assert.match(vtt, /^WEBVTT/);
        assert.match(vtt, /(00:)?00:00\.500 --> (00:)?00:01\.500\nHello <i>there<\/i>/);
    } finally { t.close(); }
});
