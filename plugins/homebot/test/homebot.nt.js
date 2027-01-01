'use strict';
// The HomeBot remote over a real Express app: who may call it, and what each action sends to the screen.
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { fakeCtx } = require('../../../server/plugins/testing');
const { openDb } = require('../../../server/db');
const { savedItems } = require('../../../server/sdk');
const { createTargetRegistry } = require('../../remote/server/targets');
const { register } = require('../server');

const EMAIL = 'owner@example.com';
const NOW = Date.parse('2026-12-25T12:00:00Z');
const T = (id, name, more = {}) => ({ id, type: 'movie', name, year: 2020, rating: 7, genres: ['Drama'], genreIds: [18], language: 'en', runtimeMin: 130, reasons: ['Because you love X'], ...more });

async function boot({ boundTo = '/api/homebot', link = {}, linked = true, key = 'k'.repeat(40) } = {}) {
    const db = openDb(':memory:', ':memory:');
    db.raw.prepare('INSERT INTO profiles (id, name, is_kid, created_at) VALUES (1, \'Owner\', 0, \'x\')').run();
    const registry = createTargetRegistry({ now: () => NOW });
    const sent = [];
    registry.registerTarget({ targetId: 'mac', name: 'Mac mini', isDesktop: true }, { login: EMAIL });
    registry.attachTargetStream('mac', { sendEvent: (event, data) => { if (event === 'command') sent.push([data.action, data.payload]); } }, null, { login: EMAIL });
    registry.registerTarget({ targetId: 'other', name: 'Not yours' }, { login: 'someone@example.com' });
    const feedback = [];
    const titles = { tt100: T('tt100', 'A Film'), tt200: T('tt200', 'A Show', { type: 'series' }) };
    const plugins = {
        mcp: { linkOf: () => (linked ? { profile: { id: 1, name: 'Owner', isKid: false }, canAdd: true, canHistory: true, ...link } : null) },
        remote: { registry },
        skip: { segments: async (id) => (id ? { segments: [{ type: 'intro', start: 60, end: 120, source: 'introdb' }, { type: 'credits', start: 9000, end: null, source: 'x' }] } : null) },
        foryou: {
            rowsFor: async () => ({ rows: [
                { items: [T('tt1', 'One', { genres: ['Horror'], runtimeMin: 90 }), T('tt2', 'Two')] },
                { items: [T('tt3', 'Three', { language: 'hi' }), T('tt1', 'One')] },
            ] }),
            store: { getFeedbackMap: () => new Map([['tt9', { signal: -1 }]]), setFeedback: (...a) => feedback.push(a) },
        },
    };
    const services = {
        tmdb: {
            configured: () => true,
            search: async () => ({ items: [titles.tt100] }),
            discover: async (f) => { if (f.genres.includes('Horror') && f.type === 'series') throw new Error('unknown_genre:Horror'); return { items: [T('tt1', 'One'), T('tt8', 'Eight'), T('tt9', 'Dismissed')] }; },
            byImdb: async (id) => (titles[id] ? { kind: titles[id].type === 'series' ? 'tv' : 'movie', tmdbId: id, type: titles[id].type } : null),
            details: async (_k, id) => ({ ...titles[id], overview: 'About it', poster: null }),
        },
        upnext: {
            continueWatching: async () => [{ id: 'tt100', type: 'movie', name: 'A Film', mode: 'resume', remainingMs: 3960000, progress: 0.35 }, { id: 'tt5', name: 'Later', mode: 'upcoming' }],
            upcoming: async () => [{ metaId: 'tt200', name: 'A Show', season: 2, episode: 5, title: 'Five', released: '2026-12-24T21:00:00.000Z' }],
            continueFor: async () => [{ mode: 'next', season: 2, episode: 5 }],
            episodesOf: async () => [{ season: 2, episode: 5, title: 'Five', released: '2026-12-24T21:00:00.000Z', watched: false }, { season: 2, episode: 6, title: null, released: '2026-12-31T21:00:00.000Z', watched: false }],
        },
        library: { getByImdb: () => null },
    };
    const app = express();
    app.use(express.json());
    const f = fakeCtx({ id: 'homebot', app, db, services, plugins, env: { MCP_LOCAL_TOKEN: key }, login: { email: EMAIL, isAdmin: true, boundTo } });
    register(f.ctx, { now: () => NOW });
    const server = app.listen(0, '127.0.0.1');
    await require('node:events').once(server, 'listening');
    const ask = async (body) => {
        const r = await fetch(`http://127.0.0.1:${server.address().port}/api/homebot`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        return { status: r.status, body: await r.json().catch(() => null) };
    };
    return { ask, sent, registry, feedback, db, disabled: f.disabled, close: () => server.close() };
}

test('off without a key; refused for a browser login, an assistant, or an unlinked profile', async () => {
    const off = await boot({ key: 'short' });
    assert.match(off.disabled(), /MCP_LOCAL_TOKEN/);
    off.close();
    for (const boundTo of [undefined, '/api/mcp']) {
        // null: a default parameter would replace undefined
        const x = await boot({ boundTo: boundTo || null });
        assert.equal((await x.ask({ do: 'screens' })).status, 403);
        x.close();
    }
    const x = await boot({ linked: false });
    assert.equal((await x.ask({ do: 'screens' })).body.error, 'not_linked');
    x.close();
});

test('an action name that cannot be a string does not stop the server', async () => {
    const x = await boot();
    assert.equal((await x.ask({ do: { toString: 1 } })).status, 500);
    assert.equal((await x.ask({ do: 'screens' })).status, 200);
    x.close();
});

test('home lists what to carry on with and new episodes, only when the link allows it', async () => {
    const x = await boot();
    const { body } = await x.ask({ do: 'home' });
    assert.deepEqual(body.continue.map((c) => [c.id, c.minutesLeft, c.progress, c.resume]), [['tt100', 66, 0.35, true]]);
    assert.deepEqual(body.episodes.map((e) => [e.id, e.season, e.episode, e.out]), [['tt200', 2, 5, true]]);
    x.close();
    const y = await boot({ link: { canHistory: false } });
    assert.equal((await y.ask({ do: 'home' })).status, 403);
    y.close();
});

test('for you mixes the rows, filters by mood and tops up without dismissed titles', async () => {
    const x = await boot();
    const ids = async (mood) => (await x.ask({ do: 'foryou', mood })).body.titles.map((t) => t.id);
    assert.deepEqual(await ids('all'), ['tt1', 'tt3', 'tt2']);
    assert.deepEqual(await ids('scary'), ['tt1', 'tt8']);
    assert.deepEqual(await ids('short'), ['tt1']);
    assert.deepEqual((await x.ask({ do: 'foryou', mood: 'scary', type: 'series' })).body.titles.map((t) => t.id), ['tt1']);
    assert.deepEqual(await ids('constructor'), ['tt1', 'tt3', 'tt2']);
    x.close();
});

test('a series says which episode is next and which are not out yet', async () => {
    const x = await boot();
    const { body } = await x.ask({ do: 'title', id: 'tt200', type: 'series' });
    assert.deepEqual([body.season, body.episode, body.resume, body.episodes.map((e) => e.out)], [2, 5, false, [true, false]]);
    assert.equal((await x.ask({ do: 'title', id: '../x', type: 'movie' })).status, 400);
    assert.equal((await x.ask({ do: 'title', id: 'tt404', type: 'movie' })).status, 404);
    x.close();
});

test('play sends a title to the screen; the same title again resumes or starts over', async () => {
    const x = await boot();
    await x.ask({ do: 'play', screen: 'mac', id: 'tt200', type: 'series', season: 2, episode: 5 });
    assert.deepEqual(x.sent.pop(), ['playTitle', { id: 'tt200', type: 'series', season: 2, episode: 5, fromStart: false }]);
    x.registry.updateState({ targetId: 'mac', state: 'paused', nowPlaying: { title: 'Five', showName: 'A Show', type: 'series', metaId: 'tt200', videoId: 'tt200:2:5', timeMs: 70000, durationMs: 3000000, paused: true, volume: 40 } }, { login: EMAIL });
    await x.ask({ do: 'play', screen: 'mac', id: 'tt200', type: 'series', season: 2, episode: 5 });
    assert.equal(x.sent.pop()[0], 'resume');
    await x.ask({ do: 'play', screen: 'mac', id: 'tt200', type: 'series', season: 2, episode: 5, fromStart: true });
    assert.deepEqual(x.sent.pop(), ['seek', { timeMs: 0 }]);
    const { screens } = (await x.ask({ do: 'screens' })).body;
    assert.equal(screens.length, 1); // another login's screen is not listed
    const p = screens[0].playing;
    assert.deepEqual([p.title, p.season, p.episode, p.seconds, p.duration, p.paused, p.volume], ['A Show', 2, 5, 70, 3000, true, 40]);
    assert.equal(p.loading, false);
    assert.deepEqual(p.segments, [{ type: 'intro', start: 60, end: 120 }]); // credits past the end of this file are dropped
    x.close();
});

test('the buttons map to commands; bad ones, and closed or foreign screens, are refused', async () => {
    const x = await boot();
    const press = (b) => x.ask({ do: 'control', screen: 'mac', ...b });
    for (const action of ['pause', 'resume', 'next', 'stop']) {
        assert.equal((await press({ action })).status, 200);
        assert.equal(x.sent.pop()[0], action);
    }
    await press({ action: 'seek', seconds: 12.3456 });
    assert.deepEqual(x.sent.pop(), ['seek', { timeMs: 12346 }]);
    await press({ action: 'volume', volume: 400 });
    assert.deepEqual(x.sent.pop(), ['setVolume', { volume: 100 }]);
    assert.equal((await press({ action: 'seek' })).status, 400);
    assert.equal((await press({ action: 'navigate' })).status, 400);
    assert.equal((await press({ action: 'toString' })).status, 400);
    assert.equal((await x.ask({ do: 'control', screen: 'other', action: 'pause' })).status, 409);
    assert.equal((await x.ask({ do: 'toString' })).status, 400);
    assert.equal(x.sent.length, 0);
    x.close();
});

test('save and not for me', async () => {
    const x = await boot();
    assert.equal((await x.ask({ do: 'save', id: 'tt100', type: 'movie' })).body.saved, true);
    assert.deepEqual(savedItems(x.db.raw, 1).map((i) => i._id), ['tt100']);
    assert.deepEqual((await x.ask({ do: 'saved' })).body.titles.map((t) => t.title), ['A Film']);
    assert.deepEqual((await x.ask({ do: 'saved', type: 'series' })).body.titles, []);
    await x.ask({ do: 'dismiss', id: 'tt100', type: 'movie' });
    await x.ask({ do: 'dismiss', id: 'tt100', type: 'movie', undo: true });
    assert.deepEqual(x.feedback.map((f) => f[1].signal), [-1, 0]);
    x.close();
    const y = await boot({ link: { canAdd: false } });
    assert.equal((await y.ask({ do: 'save', id: 'tt100', type: 'movie' })).status, 403);
    y.close();
});
