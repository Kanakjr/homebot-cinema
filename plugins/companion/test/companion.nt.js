'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('net');
const { createBridge, pickTarget, toNowPlaying, episodeLabel, STALE_MS, STALE_PLAYING_MS } = require('../server/bridge');
const { register } = require('../server');

function fakeRegistry() {
    const sinks = [];
    const sent = [];
    return {
        sinks, sent,
        attachControllerStream(res) { sinks.push(res); res.sendEvent('targets', { targets: [] }); },
        sendCommand(targetId, action, payload) { sent.push({ targetId, action, payload }); return { ok: true }; },
        targets: [],
        listTargets() { return this.targets; },
        emit(targets) { this.targets = targets; sinks.forEach((s) => s.sendEvent('targets', { targets })); },
    };
}

const playing = (over = {}) => ({
    id: 'mac', name: 'Mac mini', state: 'playing', updatedAt: '2026-12-17T10:00:00Z',
    nowPlaying: { title: 'Dune', type: 'movie', timeMs: 61000, durationMs: 9360000, paused: false, volume: 80, videoId: 'tt1' },
    ...over,
});

test('maps targets to now-playing messages', () => {
    assert.equal(episodeLabel('tt0903747:2:5'), 'S2 E5');
    assert.deepEqual(toNowPlaying(null), { t: 'np', state: 'idle' });
    const m = toNowPlaying(playing());
    assert.deepEqual([m.title, m.kind, m.pos, m.dur, m.vol, m.state], ['Dune', 'movie', 61, 9360, 80, 'playing']);
    const ep = toNowPlaying(playing({ nowPlaying: { title: 'Ozymandias', showName: 'Breaking Bad', type: 'series', videoId: 'tt0903747:5:14' } }));
    assert.deepEqual([ep.title, ep.sub, ep.kind], ['Breaking Bad', 'S5 E14', 'episode']);
    const t = pickTarget([playing({ id: 'a', state: 'paused' }), playing({ id: 'b' }), { id: 'c', state: 'idle' }], 'a');
    assert.equal(t.id, 'b');
});

test('a target that stopped reporting counts as idle', () => {
    const now = 1_000_000;
    const at = (ms) => playing({ nowPlaying: { ...playing().nowPlaying, updatedAt: ms } });
    assert.equal(pickTarget([at(now - 5000)], null, now).id, 'mac');
    assert.equal(pickTarget([at(now - STALE_MS - 1)], null, now), null);
});

test('quitting the app mid-film ends movie mode in seconds, not ~25 s', () => {
    // remote keeps a quit app "playing" and online; only the reports stop.
    const now = 1_000_000;
    const at = (ms, over = {}) => playing({ ...over, nowPlaying: { ...playing().nowPlaying, updatedAt: ms } });
    assert.equal(pickTarget([at(now - STALE_PLAYING_MS - 1)], null, now), null);
    assert.ok(STALE_PLAYING_MS <= 12000);
    // paused targets keep the longer window
    assert.equal(pickTarget([at(now - STALE_PLAYING_MS - 1, { state: 'paused' })], null, now).id, 'mac');
    // a remote that reports the receiver stream closing drops it at once
    assert.equal(pickTarget([at(now - 1000, { connected: false })], null, now), null);
    assert.equal(pickTarget([at(now - 1000, { connected: true })], null, now).id, 'mac');
});

test('register stays off without a token or without remote', () => {
    let reason = null;
    const ctx = { config: { get: (k, d) => d }, plugins: { get: () => null }, disable: (r) => { reason = r; }, log: { info() { /* quiet */ } } };
    register(ctx);
    assert.match(reason, /COMPANION_TOKEN/);
    ctx.config.get = (k, d) => (k === 'COMPANION_TOKEN' ? 'x' : d);
    register(ctx);
    assert.match(reason, /remote/);
});

test('talks to the companion over TCP: hello, np, commands, idle', async () => {
    const lines = [];
    let client;
    const server = net.createServer((s) => {
        client = s;
        s.setEncoding('utf8');
        let buf = '';
        s.on('data', (d) => {
            buf += d;
            let i;
            while ((i = buf.indexOf('\n')) >= 0) { lines.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); }
        });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const reg = fakeRegistry();
    const bridge = createBridge({ registry: reg, token: 'tok', log: null, connect: () => net.createConnection({ host: '127.0.0.1', port: server.address().port }) });
    bridge.start();
    const wait = (pred) => new Promise((res, rej) => {
        const t0 = Date.now();
        const iv = setInterval(() => { if (pred()) { clearInterval(iv); res(); } else if (Date.now() - t0 > 2000) { clearInterval(iv); rej(new Error('timeout ' + JSON.stringify(lines))); } }, 10);
    });
    await wait(() => lines.length >= 2);
    assert.deepEqual(lines[0], { t: 'hello', role: 'cinema', token: 'tok' });
    assert.equal(lines[1].state, 'idle');

    reg.emit([playing()]);
    await wait(() => lines.some((l) => l.title === 'Dune'));
    client.write(JSON.stringify({ t: 'cmd', action: 'seek', payload: { timeMs: 90000 } }) + '\n');
    client.write(JSON.stringify({ t: 'cmd', action: 'rm -rf', payload: {} }) + '\n');
    client.write(JSON.stringify({ t: 'ping' }) + '\n');
    await wait(() => reg.sent.length === 1 && lines.some((l) => l.t === 'pong'));
    assert.deepEqual(reg.sent[0], { targetId: 'mac', action: 'seek', payload: { timeMs: 90000 } });

    reg.emit([]);
    await wait(() => lines[lines.length - 1].state === 'idle');
    bridge.stop();
    server.close();
});

test('skip segments ride along in np, and only the subtitle key is forwarded', async () => {
    const { boardSegments } = require('../server/bridge');
    assert.deepEqual(boardSegments([{ type: 'intro', start: 61.04, end: 92.96, source: 'introdb' }, { type: 'postcredits', start: 1, end: 2 }, { type: 'x' }]),
        [{ type: 'intro', start: 61, end: 93 }]);
    const reg = fakeRegistry();
    const sentLines = [];
    const sock = new (require('events'))();
    sock.write = (l) => sentLines.push(JSON.parse(l));
    sock.setEncoding = () => undefined;
    sock.destroy = () => undefined;
    let lookups = 0;
    const bridge = createBridge({
        registry: reg, token: 't', log: null, connect: () => sock,
        segmentsFor: async (id) => { lookups++; return { segments: [{ type: 'intro', start: 60, end: 90 }], id }; },
    });
    bridge.start();
    sock.emit('connect');
    reg.emit([playing()]);
    await new Promise((r) => setTimeout(r, 20));
    reg.emit([playing({ nowPlaying: { ...playing().nowPlaying, timeMs: 65000 } })]);
    const last = sentLines.filter((l) => l.t === 'np').pop();
    assert.deepEqual(last.seg, [{ type: 'intro', start: 60, end: 90 }]);
    assert.equal(lookups, 1); // cached per videoId
    assert.equal(bridge.onCommand({ action: 'key', payload: { key: 'Escape' } }).ok, false);
    bridge.onCommand({ action: 'key', payload: { key: 'C' } });
    assert.deepEqual(reg.sent.pop(), { targetId: 'mac', action: 'key', payload: { key: 'c', code: 'KeyC', keyCode: 67 } });
    bridge.stop();
});

test('segments: a failed IntroDB lookup is asked again later, not remembered as "none"', async () => {
    const sentLines = [];
    const sock = new (require('events'))();
    sock.setEncoding = () => undefined;
    sock.destroy = () => undefined;
    sock.write = (line) => sentLines.push(JSON.parse(line));
    const reg = fakeRegistry();
    let t = 1_000_000;
    let lookups = 0;
    const bridge = createBridge({
        registry: reg, token: 't', log: null, connect: () => sock, now: () => t, segmentRetryMs: 1000,
        segmentsFor: async () => (++lookups === 1
            ? { segments: [], introdb: 'error' }
            : { segments: [{ type: 'intro', start: 60, end: 90 }], introdb: 'found' }),
    });
    bridge.start();
    sock.emit('connect');
    const play = (timeMs) => reg.emit([playing({ nowPlaying: { ...playing().nowPlaying, timeMs }, seenAt: t, updatedAt: t })]);
    const settle = () => new Promise((r) => setTimeout(r, 20));
    play(1000); await settle();
    play(2000); await settle();
    assert.equal(lookups, 1); // not on every update
    t += 1500;
    play(3000); await settle();
    assert.equal(lookups, 2);
    assert.deepEqual(sentLines.filter((l) => l.t === 'np').pop().seg, [{ type: 'intro', start: 60, end: 90 }]);
    bridge.stop();
});

test('home panel: relays the switch and scenes, admin only, unavailable without the companion', async () => {
    const express = require('express');
    const { fakeCtx } = require('../../../server/plugins/testing');
    const sock = new (require('events'))();
    const sent = [];
    const scenes = [{ id: 'red', name: 'Red' }];
    const fromCompanion = (msg) => sock.emit('data', JSON.stringify({ t: 'home', available: true, scenes, ...msg }) + '\n');
    sock.setEncoding = () => undefined;
    sock.destroy = () => undefined;
    sock.write = (line) => {
        const msg = JSON.parse(line);
        if (msg.t !== 'home') return;
        sent.push(msg);
        setImmediate(() => fromCompanion({ auto: msg.auto !== false, hold: msg.scene || null }));
    };

    const serve = async (login) => {
        const app = express();
        app.use(express.json());
        const { ctx } = fakeCtx({ id: 'companion', app, env: { COMPANION_TOKEN: 't' }, login });
        const withRemote = { ...ctx, plugins: { get: (id) => (id === 'remote' ? { registry: fakeRegistry() } : null) } };
        const { bridge } = register(withRemote, { connect: () => sock });
        const server = app.listen(0, '127.0.0.1');
        await new Promise((r) => server.once('listening', r));
        const call = (body) => fetch(`http://127.0.0.1:${server.address().port}/api/companion/home`,
            body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
        return { bridge, call, close: () => { bridge.stop(); server.close(); } };
    };

    const admin = await serve({ email: 'a@example.com', isAdmin: true });
    sock.emit('connect');
    // an older companion never says "home": no panel
    assert.equal((await (await admin.call()).json()).available, false);
    assert.equal((await admin.call({ auto: false })).status, 503);

    fromCompanion({ auto: true, hold: null });
    assert.equal((await (await admin.call()).json()).available, true);
    assert.equal((await (await admin.call({ scene: 'red' })).json()).hold, 'red');
    assert.equal((await (await admin.call({ auto: false })).json()).auto, false);
    assert.equal((await admin.call({ scene: 'disco' })).status, 400);
    assert.deepEqual(sent, [{ t: 'home', scene: 'red' }, { t: 'home', auto: false }]);
    // a companion without a dimmer says no level, and none is sent to it
    assert.equal('level' in (await (await admin.call()).json()), false);
    await admin.call({ level: 40 });
    assert.equal(sent.length, 2);

    fromCompanion({ auto: true, hold: 'level', level: 30, scenes: [{ id: 'red', name: 'Red', color: '#e5383b' }, { id: 'x', name: 'X', color: 'url(y)' }] });
    const dimmed = await (await admin.call()).json();
    assert.deepEqual([dimmed.hold, dimmed.level], ['level', 30]);
    fromCompanion({ auto: false, hold: null, level: 40, scene: 'red' });
    assert.equal((await (await admin.call()).json()).scene, 'red');
    fromCompanion({ auto: true, hold: 'level', level: 30, scenes: [{ id: 'red', name: 'Red', color: '#e5383b' }, { id: 'x', name: 'X', color: 'url(y)' }] });
    assert.deepEqual(dimmed.scenes, [{ id: 'red', name: 'Red', color: '#e5383b' }, { id: 'x', name: 'X' }]);
    assert.equal((await admin.call({ level: 0 })).status, 400);
    assert.equal((await admin.call({ level: 40 })).status, 200);
    assert.deepEqual(sent[2], { t: 'home', level: 40 });

    sock.emit('close');
    assert.equal((await (await admin.call()).json()).available, false);
    admin.close();

    const guest = await serve({ email: 'g@example.com', isAdmin: false });
    assert.equal((await guest.call()).status, 403);
    guest.close();
});
