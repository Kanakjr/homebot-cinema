'use strict';
// Intro detection with made-up audio only: tones and noise from a seeded generator.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const express = require('express');
const { fingerprint, RATE } = require('../server/detect/fingerprint');
const { detectSeason } = require('../server/detect/match');
const { packPrint, unpackPrint } = require('../server/detect/prints');
const { startWorker } = require('../server/detect/runner');
const { secondsToRead } = require('../server/detect/worker');
const { createDetector, MIGRATION } = require('../server/detect/scheduler');
const { createActivity } = require('../../../server/activity');
const { openDb } = require('../../../server/db');
const { fakeCtx } = require('../../../server/plugins/testing');
const plugin = require('../server');

function random(seed) {
    let s = seed >>> 0;
    return () => {
        s = (s + 0x6D2B79F5) >>> 0;
        let t = Math.imul(s ^ (s >>> 15), 1 | s);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** "Music": three random tones and a little noise, changing every quarter second. Each seed sounds different. */
function sound(seed, seconds) {
    const next = random(seed);
    const out = new Int16Array(Math.round(seconds * RATE));
    const step = RATE / 4;
    for (let from = 0; from < out.length; from += step) {
        const tones = [0, 1, 2].map(() => ({ hz: 300 + next() * 1700, amp: 1000 + next() * 3000 }));
        for (let i = from; i < Math.min(out.length, from + step); i++) {
            let v = (next() - 0.5) * 800;
            for (const t of tones) v += t.amp * Math.sin(2 * Math.PI * t.hz * i / RATE);
            out[i] = v;
        }
    }
    return out;
}

const join = (...parts) => {
    const out = new Int16Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) { out.set(p, at); at += p.length; }
    return out;
};

/** Quieter and noisier, standing in for another encode. */
const reencode = (samples, seed) => {
    const next = random(seed);
    return samples.map((v) => v * 0.6 + (next() - 0.5) * 500);
};

const THEME = sound(1, 20);
const episode = (n, at, theme = THEME) => join(sound(100 + n, at), theme, sound(200 + n, 100 - at - theme.length / RATE));
const file = (id, ep, samples) => ({ id, episode: ep, print: fingerprint(samples) });
const near = (value, expected, slack = 1.5) => assert.ok(Math.abs(value - expected) <= slack, `${value} is not near ${expected}`);

test('finds the shared theme wherever each episode puts it, across encodes; an episode without it gets nothing', async () => {
    const files = [
        file(1, 1, episode(1, 5.3)),
        file(2, 2, reencode(episode(2, 41.07), 9)),
        file(3, 3, episode(3, 66.5)),
        file(4, 4, sound(104, 100)), // no intro
        file(5, 5, reencode(episode(5, 23.9), 10)),
    ];
    const r = await detectSeason(files);
    for (const [id, at] of [[1, 5.3], [2, 41.07], [3, 66.5], [5, 23.9]]) {
        near(r.get(id).start, at);
        near(r.get(id).end, at + 20);
        assert.ok(r.get(id).support >= 2 && r.get(id).confidence > 0.4);
    }
    assert.strictEqual(r.get(4), null);
});

test('one other episode is not enough, and copies of an episode never vote for each other', async () => {
    const two = await detectSeason([file(1, 1, episode(1, 10)), file(2, 2, episode(2, 30)), file(3, 3, sound(103, 100))]);
    assert.deepStrictEqual([...two.values()], [null, null, null]);
    const copies = await detectSeason([
        file(1, 1, episode(1, 10)), file(2, 1, reencode(episode(1, 10), 3)), file(3, 1, reencode(episode(1, 10), 4)),
        file(4, 2, sound(102, 100)), file(5, 3, sound(103, 100)),
    ]);
    assert.ok([...copies.values()].every((v) => v === null));
});

test('shared audio under the minimum length is ignored', async () => {
    const sting = sound(7, 6);
    const r = await detectSeason([1, 2, 3, 4].map((n) => file(n, n, episode(n, 10 * n, sting))));
    assert.ok([...r.values()].every((v) => v === null));
});

test('silence is not an intro', async () => {
    const quiet = new Int16Array(30 * RATE);
    const r = await detectSeason([1, 2, 3, 4].map((n) => file(n, n, episode(n, 10 * n, quiet))));
    assert.ok([...r.values()].every((v) => v === null));
});

test('fingerprints survive storage, and reading stops at the middle of a short file', () => {
    const print = fingerprint(sound(3, 10));
    const back = unpackPrint(packPrint(print));
    assert.deepStrictEqual([...back.hashes], [...print.hashes]);
    assert.deepStrictEqual([...back.voiced], [...print.voiced]);
    assert.strictEqual(secondsToRead(2600), 720);
    assert.strictEqual(secondsToRead(660), 330);
    assert.strictEqual(secondsToRead(0), 720);
});

let hasFfmpeg = true;
try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); } catch (_) { hasFfmpeg = false; }

test('the worker process reads a real audio file with ffmpeg, and can be stopped', { skip: !hasFfmpeg }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skip-detect-'));
    const wav = path.join(dir, 'a.wav');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'anoisesrc=d=80:a=0.3:r=8000', wav]);
    const { print } = await startWorker({ op: 'print', file: wav }).done;
    near(unpackPrint(Buffer.from(print, 'base64')).hashes.length * 0.128, 40, 1); // half of 80 s
    const w = startWorker({ op: 'print', file: wav });
    w.stop();
    await assert.rejects(w.done, (e) => e.stopped === true);
    fs.rmSync(dir, { recursive: true, force: true });
});

// ---------- the background job, with a fake library and a fake worker ----------

function setup({ episodes = 4, perDay = 40, results = null } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skip-job-'));
    const paths = new Map();
    const old = new Date(Date.now() - 3600 * 1000);
    for (let n = 1; n <= episodes; n++) {
        const p = path.join(dir, `e${n}.mkv`);
        fs.writeFileSync(p, `episode ${n}`);
        fs.utimesSync(p, old, old);
        paths.set(n, p);
    }
    fs.mkdirSync(path.join(dir, 'movie'));
    paths.set(99, path.join(dir, 'movie', 'film.mkv'));
    const library = {
        // item 2 is a movie in its own folder (its file id is 99)
        list: ({ type } = {}) => ({ items: type === 'series' ? [{ id: 1 }] : [{ id: 1 }, { id: 2 }] }),
        get: (id) => (id === 2 ? { id: 2, files: [{ id: 99 }] } : {
            id: 1, imdbId: 'tt1', seasons: [{ season: 1, episodes: [...paths.keys()].filter((n) => n !== 99).map((n) => ({ episode: n, files: [{ id: n }] })) }],
        }),
        filePath: (id) => paths.get(id) || null,
        coldRootList: () => [],
    };
    const db = openDb(dir, 'job.db');
    db.raw.exec(MIGRATION);
    const state = { busy: false, requests: [], dir, paths, library };
    const start = (request) => {
        state.requests.push(request);
        let reject;
        const done = new Promise((resolve, no) => {
            reject = no;
            if (state.hang) return;
            if (request.op === 'print') resolve({ print: packPrint(fingerprint(sound(1, 2))).toString('base64') });
            else resolve({ results: results || request.files.map((f) => [f.id, { start: 30, end: 50, confidence: 0.8, support: 3 }]) });
        });
        return { done, stop: () => reject(Object.assign(new Error('stopped'), { stopped: true })) };
    };
    state.detector = createDetector({
        raw: db.raw, library, isInsideRoots: () => true, busy: () => state.busy, log: { info: () => undefined, warn: () => undefined },
        perDay, minSeconds: 10, start, watchMs: 5,
    });
    state.close = () => { db.raw.close(); fs.rmSync(dir, { recursive: true, force: true }); };
    return state;
}

test('the job waits while busy, then analyses one file at a time and answers for unchanged files only', async () => {
    const s = setup();
    s.busy = true;
    assert.strictEqual(await s.detector.tick(), 'busy');
    assert.strictEqual(s.requests.length, 0);
    s.busy = false;
    assert.strictEqual(await s.detector.tick(), 'done');
    assert.deepStrictEqual(s.requests.map((r) => r.op), ['print', 'print', 'print', 'print', 'match']);
    assert.deepStrictEqual(await s.detector.segmentFor(2), { type: 'intro', start: 30, end: 50, source: 'detected', confidence: 0.8 });
    assert.strictEqual(await s.detector.tick(), 'idle'); // nothing changed: nothing redone
    fs.appendFileSync(s.paths.get(2), 'another cut');
    assert.strictEqual(await s.detector.segmentFor(2), null);
    s.close();
});

test('a daily limit, and it carries on where it stopped', async () => {
    const s = setup({ perDay: 3 });
    assert.strictEqual(await s.detector.tick(), 'limit');
    assert.strictEqual(await s.detector.tick(), 'limit');
    assert.strictEqual(s.requests.length, 3);
    s.close();
});

test('playback starting stops the worker, and the file is tried again', async () => {
    const s = setup();
    s.hang = true;
    const running = s.detector.tick();
    setTimeout(() => { s.busy = true; }, 30);
    assert.strictEqual(await running, 'busy');
    s.hang = false;
    s.busy = false;
    assert.strictEqual(await s.detector.tick(), 'done');
    assert.strictEqual(s.requests.filter((r) => r.op === 'print').length, 5);
    s.close();
});

test('waits while a video in the folder is being written; short seasons and cold storage are left alone', async () => {
    const s = setup();
    const writing = path.join(s.dir, 'other.tmp.mp4');
    fs.writeFileSync(writing, 'x');
    assert.strictEqual(await s.detector.tick(), 'busy');
    fs.rmSync(writing);
    const converting = path.join(s.dir, 'movie', 'film.tmp.mp4'); // a conversion in another title's folder
    fs.writeFileSync(converting, 'x');
    assert.strictEqual(await s.detector.tick(), 'busy');
    fs.rmSync(converting);
    s.library.coldRootList = () => [s.dir];
    assert.strictEqual(await s.detector.tick(), 'idle');
    assert.strictEqual(s.requests.length, 0);
    s.close();
    const two = setup({ episodes: 2 });
    assert.strictEqual(await two.detector.tick(), 'idle');
    two.close();
});

// ---------- the route ----------

async function serve(s, { env = { SKIP_DETECT: '1' }, chapters = [] } = {}) {
    const app = express();
    const db = openDb(s.dir, 'route.db');
    const { ctx } = fakeCtx({ id: 'skip', app, db, env: { SKIP_INTRODB_URL: 'off', ...env }, services: { library: s.library, activity: { busy: () => false } } });
    const scoped = { ...ctx, sdk: { ...ctx.sdk, isInsideRoots: () => true } };
    plugin.register(scoped, { chapterReader: { read: async () => chapters }, detectEveryMs: 0 });
    db.raw.prepare('INSERT INTO skip_detected VALUES (1, ?, 30, 50, 0.8, 3)')
        .run(`${fs.statSync(s.paths.get(1)).size}:${Math.round(fs.statSync(s.paths.get(1)).mtimeMs)}`);
    const server = app.listen(0, '127.0.0.1');
    await require('node:events').once(server, 'listening');
    const get = async (query) => (await (await fetch(`http://127.0.0.1:${server.address().port}/api/skip/segments?${query}`)).json()).segments;
    return { get, close: () => { server.close(); db.raw.close(); } };
}

test('a detected intro is returned for its file only, after anything published', async () => {
    const s = setup();
    let api = await serve(s);
    assert.deepStrictEqual((await api.get('videoId=tt1:1:1&file=lf_1')).map((x) => x.source), ['detected']);
    assert.deepStrictEqual(await api.get('videoId=tt1:1:1'), []); // a stream may be another cut
    api.close();
    fs.rmSync(path.join(s.dir, 'route.db'));
    api = await serve(s, { chapters: [{ type: 'intro', start: 100, end: 130, source: 'chapters' }] });
    assert.deepStrictEqual((await api.get('file=lf_1')).map((x) => x.source), ['chapters']);
    api.close();
    fs.rmSync(path.join(s.dir, 'route.db'));
    api = await serve(s, { chapters: [{ type: 'recap', start: 20, end: 40, source: 'chapters' }] });
    assert.deepStrictEqual((await api.get('file=lf_1')).map((x) => x.type), ['recap']); // overlaps: published wins
    api.close();
    fs.rmSync(path.join(s.dir, 'route.db'));
    api = await serve(s, { env: {} }); // off by default
    assert.deepStrictEqual(await api.get('file=lf_1'), []);
    api.close();
    s.close();
});

// ---------- what counts as busy ----------

test('busy while video is served or converted, and for a while after', () => {
    let time = 0;
    let converting = false;
    const a = createActivity({ now: () => time, quietMs: 100, converting: () => converting });
    const request = (originalUrl, method = 'GET') => {
        let end = () => undefined;
        a.middleware({ originalUrl, method }, { once: (_e, fn) => { end = fn; } }, () => undefined);
        return () => end();
    };
    assert.strictEqual(a.busy(), true); // just started
    time = 200;
    for (const url of ['/api/library', '/stats.json', `/${'a'.repeat(40)}/0/stats.json`, '/api/nowplaying']) request(url);
    assert.strictEqual(a.busy(), false);
    for (const url of ['/api/downloads/stream/lf_1/video.mp4', '/hlsv2/x/video0.m4s', `/${'a'.repeat(40)}/0`, `/streaming/${'a'.repeat(40)}/0`]) {
        const end = request(url);
        time += 1000;
        assert.strictEqual(a.busy(), true, url); // still open
        end();
        time += 101;
        assert.strictEqual(a.busy(), false, url);
    }
    request('/api/nowplaying', 'POST')();
    assert.strictEqual(a.busy(), true);
    time += 101;
    converting = true;
    assert.strictEqual(a.busy(), true);
});
