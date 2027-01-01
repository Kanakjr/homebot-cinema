'use strict';
// The endpoint end to end over a real Express app: who may call it, both protocol generations, the tools and the links.

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { openDb } = require('../../../server/db');
const { savedItems, saveItem } = require('../../../server/sdk');
const { fakeCtx } = require('../../../server/plugins/testing');
const { register } = require('../server');
const { MIGRATIONS } = require('../server/links');
const { createUpNext } = require('../../../server/upnext');
const { DEFINITIONS } = require('../server/tools');
const { BUILTIN, normalizeProfile } = require('../../../server/grabber/quality');

const EMAIL = 'member@example.com';
const NOW = Date.parse('2026-12-10T12:00:00Z');

async function boot({ isAdmin = false, env = {}, boundTo = '/api/mcp', releases = 1, playLog = true } = {}) {
    const db = openDb(':memory:', ':memory:');
    db.raw.prepare('INSERT INTO profiles (id, name, is_kid, created_at) VALUES (1, \'Secret Name\', 0, \'x\'), (2, \'Junior\', 1, \'x\')').run();
    const clock = { t: NOW };
    const titles = {
        tt100: { type: 'movie', name: 'A Film', genreIds: [27], year: 2020, poster: 'https://img/100.jpg' },
        tt200: { type: 'series', name: 'A Show', genreIds: [18], year: 2021, poster: null },
        tt300: { type: 'movie', name: 'A Cartoon', genreIds: [16, 10751], year: 2019, poster: null },
    };
    const listed = Object.entries(titles).map(([id, t]) => ({ id, ...t, rating: 7, votes: 500, overview: 'About it' }));
    const tmdb = {
        configured: () => true,
        search: async () => ({ items: listed }),
        discover: async (f) => { if (f.genres.includes('Nope')) throw new Error('unknown_genre:Nope'); return { total: 3, items: listed }; },
        similarFor: async () => ({ items: listed }),
        options: async () => ({ genres: { movie: [{ name: 'Comedy' }], series: [] } }),
        byImdb: async (id) => (titles[id] ? { kind: titles[id].type === 'series' ? 'tv' : 'movie', tmdbId: id, type: titles[id].type } : null),
        details: async (_kind, id) => ({ ...titles[id], genres: ['Drama'], overview: 'About it', rating: 7 }),
    };
    const onDisk = { imdb: new Set(), episodes: [] };
    const library = {
        imdbIdsOnServer: () => onDisk.imdb,
        episodeIds: () => onDisk.episodes,
        getByImdb: (id) => (onDisk.imdb.has(id) ? { title: titles[id].name, type: titles[id].type, fileCount: 1, files: [{ name: 'Secret.Release.mkv', path: '/Movies/x' }] } : null),
        list: () => ({ items: [{ imdbId: 'tt100', type: 'movie', title: 'A Film', year: 2020, path: '/Movies/secret', totalSize: 1 }] }),
    };
    const queued = [];
    const records = [];
    const downloads = {
        checkMedia: async (id) => records.find((r) => r.mediaId === id) || { downloaded: false },
        addDownload: async (d) => { queued.push(d); records.push({ ...d, status: 'downloading', progress: 0 }); return d; },
        listDownloads: async () => ({
            active: [{ imdbId: 'tt100', title: 'A Film', status: 'downloading', progress: 0.5, name: 'Secret.Release' }, { imdbId: null, title: 'Secret.Release.2020', status: 'downloading' }],
            completed: [], disk: { freeGB: 12 },
        }),
    };
    const monitored = [];
    const sentinel = {
        getMonitored: () => monitored,
        fetchStreams: async () => Array.from({ length: releases }, (_, i) => ({ name: 'src', title: 'Secret.Release.1080p 👤 50 💾 2 GB', infoHash: String(i + 1).padStart(40, 'a') })),
        fetchJson: async () => ({ meta: { videos: [
            { season: 1, episode: 1, released: '2025-01-01' }, { season: 1, episode: 2, released: '2025-01-08' },
            { season: 2, episode: 1, released: '2026-01-01' }, { season: 2, episode: 2, released: '2027-01-01' },
        ] } }),
        addMonitored: () => { throw new Error('replaced after register'); },
    };
    const config = normalizeProfile(BUILTIN.find((b) => b.key === 'hd-balanced').config);
    const quality = { getDefault: () => ({ id: 1, name: config.name, config }), list: () => [] };

    // the play log of the nowplaying plugin, in the shape of its history(); only ever asked for one profile
    const plays = [];
    const asked = [];
    const history = { history: ({ profileId }) => { asked.push(profileId); return { items: plays.filter((p) => p.profileId === profileId) }; } };
    const cinemeta = { id: 'tt200', name: 'A Show', videos: [
        { id: 'tt200:1:1', season: 1, episode: 1, name: 'One', released: '2026-12-01T00:00:00Z' },
        { id: 'tt200:1:2', season: 1, episode: 2, name: 'Two', released: '2026-12-08T00:00:00Z' },
        { id: 'tt200:1:3', season: 1, episode: 3, name: 'Three', released: '2026-12-15T00:00:00Z' },
    ] };
    const upnext = createUpNext({ raw: db.raw, fetchImpl: async () => ({ ok: true, json: async () => ({ meta: cinemeta }) }), now: () => clock.t });

    const app = express();
    app.use(express.json());
    const login = { email: EMAIL, isAdmin, ...(boundTo ? { boundTo } : {}) };
    const { ctx, disabled, dataPath } = fakeCtx({
        id: 'mcp', app, db, login,
        services: { tmdb, library, downloads, sentinel, quality, region: 'IN', probeMany: undefined, upnext },
        plugins: playLog ? { nowplaying: { history } } : {},
        env, boundPaths: ['/api/mcp'],
        adminFor: (_email, profileId) => isAdmin && profileId === 1,
    });
    let profile = db.raw.prepare('SELECT * FROM profiles WHERE id = 1').get();
    const testCtx = Object.create(ctx);
    Object.defineProperty(testCtx, 'auth', { value: { ...ctx.auth, requireProfile: (req, _res, next) => { req.profile = profile; next(); } } });
    register(testCtx, { now: () => clock.t });
    // core wraps addMonitored for live updates after plugins have loaded: the plugin must call through the object
    sentinel.addMonitored = (m) => { monitored.push({ ...m, scope: m.scope }); return m; };

    const srv = app.listen(0, '127.0.0.1');
    await require('node:events').once(srv, 'listening');
    const base = `http://127.0.0.1:${srv.address().port}`;
    const http = async (method, url, { body, headers = {} } = {}) => {
        const res = await fetch(base + url, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
        const text = await res.text();
        let json = null;
        try { json = JSON.parse(text); } catch (_) { /* empty */ }
        return { status: res.status, json, headers: res.headers };
    };
    const rpc = (method, params, headers) => http('POST', '/api/mcp', { body: { jsonrpc: '2.0', id: 1, method, params }, headers });
    const tool = async (name, args = {}) => {
        const r = await rpc('tools/call', { name, arguments: args });
        return { ...r.json.result.structuredContent, isError: r.json.result.isError };
    };
    // the link is made on the app's own pages, so as a normal login
    const link = async (opts = {}, profileId = 1) => {
        profile = db.raw.prepare('SELECT * FROM profiles WHERE id = ?').get(profileId);
        delete login.boundTo;
        const r = await http('PUT', '/api/mcp/link', { body: opts });
        if (boundTo) login.boundTo = boundTo;
        return r;
    };
    const saved = (p = 1) => savedItems(db.raw, p).map((i) => i._id);
    return { db, http, rpc, tool, link, saved, queued, records, monitored, onDisk, plays, asked, clock, login, disabled, dataPath, close: () => srv.close() };
}

const start = async (t, opts) => { const b = await boot(opts); t.after(b.close); return b; };

test('off until TMDB and the path-limited AUD are configured', async () => {
    const { ctx, disabled } = fakeCtx({ id: 'mcp', app: express(), services: { tmdb: { configured: () => false } } });
    register(ctx);
    assert.match(disabled(), /TMDB_API_KEY/);
    // set only where core's sign-in does not look: assistants would all be turned away, so say it is not set up
    const two = fakeCtx({ id: 'mcp', app: express(), services: { tmdb: { configured: () => true } }, settings: { mcp: { CF_ACCESS_AUD_PATHS: 'x=/api/mcp' } } });
    register(two.ctx);
    assert.match(two.disabled(), /CF_ACCESS_AUD_PATHS environment variable/);
});

test('only an assistant sign-in reaches the tools; browser sessions and foreign origins are refused', async (t) => {
    const browser = await start(t, { boundTo: null });
    assert.equal((await browser.rpc('tools/list')).status, 403);
    const s = await start(t, { env: { MCP_ALLOWED_ORIGINS: 'https://ok.example' } });
    assert.equal((await s.rpc('tools/list', {}, { origin: 'https://evil.example' })).status, 403);
    assert.equal((await s.rpc('tools/list', {}, { origin: 'https://ok.example' })).status, 200);
    assert.equal((await s.http('GET', '/api/mcp')).status, 405);
    assert.equal((await s.http('DELETE', '/api/mcp')).status, 405);
    assert.equal((await s.http('POST', '/api/mcp', { body: 'x', headers: { 'content-type': 'text/plain' } })).status, 415);
    assert.equal((await s.http('POST', '/api/mcp', { body: [{ jsonrpc: '2.0', id: 1, method: 'ping' }] })).status, 400);
    assert.equal((await s.rpc('tools/list', { pad: 'x'.repeat(70000) })).status, 413);
    // the settings routes belong to the app's own pages
    assert.equal((await s.http('GET', '/api/mcp/link')).status, 403);
});

test('2025 clients: initialize, notification, ping, list, call', async (t) => {
    const s = await start(t);
    const init = await s.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    assert.equal(init.json.result.protocolVersion, '2025-06-18');
    assert.equal(init.json.result.serverInfo.name, 'homebot-cinema');
    assert.ok(init.json.result.capabilities.tools);
    assert.equal((await s.rpc('initialize', { protocolVersion: '1999-01-01' })).json.result.protocolVersion, '2025-11-25');
    assert.equal((await s.http('POST', '/api/mcp', { body: { jsonrpc: '2.0', method: 'notifications/initialized' } })).status, 202);
    assert.deepEqual((await s.rpc('ping')).json.result, {});
    const list = (await s.rpc('tools/list', {}, { 'mcp-protocol-version': '2025-06-18' })).json.result;
    assert.deepEqual(list.tools.map((x) => x.name), DEFINITIONS.map((x) => x.name));
    assert.ok(list.tools.every((x) => x.inputSchema.type === 'object' && typeof x.annotations.readOnlyHint === 'boolean'));
    assert.equal(list.resultType, undefined);
    assert.equal((await s.rpc('tools/call', { name: 'delete_everything' })).json.error.code, -32602);
    const unknown = await s.rpc('resources/list');
    assert.deepEqual([unknown.status, unknown.json.error.code], [200, -32601]);
    assert.equal((await s.rpc('ping', {}, { 'mcp-protocol-version': '1999-01-01' })).status, 400);
});

test('2026-07-28 clients: discover, header checks, unknown version and method', async (t) => {
    const s = await start(t);
    const V = '2026-07-28';
    const meta = { _meta: { 'io.modelcontextprotocol/protocolVersion': V } };
    const headers = (method, extra = {}) => ({ 'mcp-protocol-version': V, 'mcp-method': method, ...extra });
    const found = (await s.rpc('server/discover', meta, headers('server/discover'))).json.result;
    assert.equal(found.resultType, 'complete');
    assert.ok(found.supportedVersions.includes(V));
    assert.equal(found.cacheScope, 'private');
    const called = await s.rpc('tools/call', { ...meta, name: 'list_library', arguments: {} }, headers('tools/call', { 'mcp-name': 'list_library' }));
    assert.equal(called.json.result.resultType, 'complete');
    for (const bad of [headers('tools/list'), headers('tools/call'), headers('tools/call', { 'mcp-name': 'other' })]) {
        const r = await s.rpc('tools/call', { ...meta, name: 'list_library' }, bad);
        assert.deepEqual([r.status, r.json.error.code], [400, -32020]);
    }
    const old = await s.rpc('tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': '2030-01-01' } }, headers('tools/list'));
    assert.deepEqual([old.status, old.json.error.code], [400, -32022]);
    const unknown = await s.rpc('resources/list', meta, headers('resources/list'));
    assert.deepEqual([unknown.status, unknown.json.error.code], [404, -32601]);
});

test('nothing works without a linked profile, and a PIN change ends the link', async (t) => {
    const s = await start(t);
    for (const d of DEFINITIONS) assert.equal((await s.tool(d.name, { imdb_id: 'tt100', type: 'movie', query: 'a film' })).error, 'not_linked', d.name);
    assert.equal((await s.link()).status, 200);
    assert.equal((await s.tool('list_library')).isError, false);
    s.db.raw.prepare('UPDATE profiles SET pin_hash = \'new\' WHERE id = 1').run();
    assert.equal((await s.tool('list_library')).error, 'not_linked');
    assert.equal((await s.link()).status, 200);
    delete s.login.boundTo;
    assert.deepEqual((await s.http('DELETE', '/api/mcp/link')).json, { removed: true });
    s.login.boundTo = '/api/mcp';
    assert.equal((await s.tool('list_library')).error, 'not_linked');
});

test('a link gives no more than the profile and login allow', async (t) => {
    const s = await start(t);
    assert.equal((await s.link({ canFollow: true })).status, 403, 'following is for admins');
    assert.equal((await s.link({ canDownload: true }, 2)).status, 403, 'no downloads for a kids profile');
    assert.equal((await s.link()).status, 200);
    assert.equal((await s.tool('download_title', { imdb_id: 'tt100', type: 'movie' })).error, 'not_allowed', 'downloading is off until switched on');
    assert.equal((await s.tool('follow_show', { imdb_id: 'tt200' })).error, 'not_allowed');
    assert.equal(s.queued.length + s.monitored.length, 0);
});

test('save: once, listed afterwards, and only what was saved counts as "in the library"', async (t) => {
    const s = await start(t);
    await s.link();
    s.db.raw.prepare('INSERT INTO profile_blobs (profile_id, key, json, updated_at) VALUES (1, \'library_recent\', ?, \'x\')')
        .run(JSON.stringify({ uid: null, items: { tt200: { _id: 'tt200', type: 'series', name: 'A Show', removed: false, temp: true, _mtime: '2026-12-01T00:00:00Z', state: {} } } }));
    assert.equal((await s.tool('list_library')).total, 0, 'watched is not saved');
    assert.equal((await s.tool('add_to_library', { imdb_id: 'tt100', type: 'movie' })).status, 'added');
    assert.equal((await s.tool('add_to_library', { imdb_id: 'tt100', type: 'movie' })).status, 'already_saved');
    assert.equal((await s.tool('add_to_library', { imdb_id: 'tt200', type: 'movie' })).error, 'title_not_found', 'a series is not a movie');
    assert.equal((await s.tool('add_to_library', { imdb_id: 'nonsense', type: 'movie' })).error, 'bad_imdb_id');
    assert.deepEqual((await s.tool('list_library')).titles, [{ imdb_id: 'tt100', type: 'movie', title: 'A Film', on_server: false }]);
    const found = (await s.tool('search_titles', { query: 'a' })).titles;
    assert.deepEqual(found.map((x) => [x.imdb_id, x.in_library]), [['tt100', true], ['tt200', false], ['tt300', false]]);
    assert.equal(s.db.raw.prepare('SELECT COUNT(*) n FROM audit_log WHERE action = \'mcp.library.add\'').get().n, 1);
});

test('download: queued once, saved to the library, and never twice or for what is already there', async (t) => {
    const s = await start(t);
    await s.link({ canDownload: true });
    const first = await s.tool('download_title', { imdb_id: 'tt100', type: 'movie' });
    assert.equal(first.status, 'download_started', JSON.stringify(first));
    assert.equal(s.queued.length, 1);
    assert.equal(s.queued[0].imdbId, 'tt100');
    assert.deepEqual(s.saved(), ['tt100']);
    assert.equal((await s.tool('download_title', { imdb_id: 'tt100', type: 'movie' })).status, 'already_downloading');
    s.onDisk.imdb.add('tt300');
    assert.equal((await s.tool('download_title', { imdb_id: 'tt300', type: 'movie' })).status, 'already_on_server');
    assert.equal((await s.tool('download_title', { imdb_id: 'tt200', type: 'series' })).error, 'episode_required');
    assert.equal((await s.tool('download_title', { imdb_id: 'tt200', type: 'series', season: 2, episode: 2 })).error, 'not_released_yet');
    assert.equal((await s.tool('download_title', { imdb_id: 'tt200', type: 'series', season: 9, episode: 1 })).error, 'episode_not_found');
    const episode = await s.tool('download_title', { imdb_id: 'tt200', type: 'series', season: 1, episode: 2 });
    assert.equal(episode.title, 'A Show - S01E02');
    assert.equal(s.queued[1].mediaId, 'tt200:1:2');
    assert.ok(!JSON.stringify([first, episode]).includes('Secret.Release'), 'release names are never returned');
});

test('download: nothing found, and the daily limit', async (t) => {
    const none = await start(t, { releases: 0 });
    await none.link({ canDownload: true });
    assert.equal((await none.tool('download_title', { imdb_id: 'tt100', type: 'movie' })).error, 'nothing_found');
    const s = await start(t);
    await s.link({ canDownload: true });
    for (let i = 0; i < 10; i++) s.db.raw.prepare('INSERT INTO mcp_actions (email, kind, at) VALUES (?, ?, ?)').run(EMAIL, 'download', NOW - 1000);
    assert.equal((await s.tool('download_title', { imdb_id: 'tt100', type: 'movie' })).error, 'daily_limit');
    s.clock.t = NOW + 25 * 3600 * 1000;
    assert.equal((await s.tool('download_title', { imdb_id: 'tt100', type: 'movie' })).status, 'download_started');
});

test('follow: admin and switch; new episodes by default; whole seasons only after the count is confirmed', async (t) => {
    const s = await start(t, { isAdmin: true });
    await s.link({ canFollow: true });
    const ask = await s.tool('follow_show', { imdb_id: 'tt200', seasons: [1, 2] });
    assert.deepEqual([ask.status, ask.episodes_to_download], ['needs_confirmation', 3], 'the unaired episode is not counted');
    assert.equal(s.monitored.length, 0);
    const done = await s.tool('follow_show', { imdb_id: 'tt200', seasons: [1, 2], confirm: true });
    assert.equal(done.status, 'following', JSON.stringify(done));
    assert.deepEqual(s.monitored[0].scope, { mode: 'seasons', seasons: [1, 2] });
    assert.equal((await s.tool('follow_show', { imdb_id: 'tt200' })).status, 'already_following', 'following new episodes never narrows it');
    s.monitored.length = 0;
    assert.equal((await s.tool('follow_show', { imdb_id: 'tt200' })).status, 'following');
    assert.deepEqual(s.monitored[0].scope, { mode: 'new' });
    assert.equal((await s.tool('follow_show', { imdb_id: 'tt200', seasons: [1], confirm: true })).error, 'would_stop_new_episodes');
    assert.equal(s.monitored.length, 1);
    assert.equal((await s.tool('follow_show', { imdb_id: 'tt100' })).error, 'title_not_found', 'a film cannot be followed');
    s.monitored.length = 0;
    s.monitored.push({ imdbId: 'tt200', scope: { mode: 'all' } });
    assert.equal((await s.tool('follow_show', { imdb_id: 'tt200', seasons: [1], confirm: true })).following, 'All seasons');
});

test('nothing returned carries emails, profile names, paths or release names', async (t) => {
    const s = await start(t, { isAdmin: true });
    await s.link({ canDownload: true, canFollow: true });
    s.onDisk.imdb.add('tt100');
    const all = [
        await s.tool('get_title', { imdb_id: 'tt100' }), await s.tool('list_library', { source: 'server' }), await s.tool('get_downloads'),
        await s.tool('similar_titles', { imdb_id: 'tt100' }), await s.tool('discover_titles', { type: 'movie' }),
    ];
    assert.ok(all.every((r) => !r.isError), JSON.stringify(all));
    assert.doesNotMatch(JSON.stringify(all), /Secret|@example|\/Movies|\.mkv/);
    assert.deepEqual(all[2].active.map((d) => d.imdb_id), ['tt100'], 'a download with no IMDb id is left out');
    assert.deepEqual((await s.tool('discover_titles', { type: 'movie', genres: ['Nope'] })).valid_genres, ['Comedy']);
});

test('a kids profile: filtered, and no server list, downloads or following', async (t) => {
    const s = await start(t);
    await s.link({}, 2);
    assert.equal((await s.tool('get_title', { imdb_id: 'tt100' })).error, 'not_for_kids_profile');
    assert.equal((await s.tool('add_to_library', { imdb_id: 'tt100', type: 'movie' })).error, 'not_for_kids_profile');
    assert.equal((await s.tool('add_to_library', { imdb_id: 'tt300', type: 'movie' })).status, 'added');
    assert.deepEqual((await s.tool('similar_titles', { imdb_id: 'tt300' })).titles.map((x) => x.imdb_id), ['tt300']);
    assert.equal((await s.tool('get_title', { imdb_id: 'tt300' })).on_server, undefined);
    for (const name of ['get_downloads', 'download_title', 'follow_show']) assert.equal((await s.tool(name, { imdb_id: 'tt300', type: 'movie' })).error, 'not_for_kids_profile', name);
    assert.equal((await s.tool('list_library', { source: 'server' })).error, 'not_for_kids_profile');
    assert.deepEqual(s.saved(2), ['tt300']);
    assert.equal(saveItem(s.db.raw, 2, { id: 'tt300', type: 'movie', name: 'A Cartoon' }, NOW), 'already_saved');
});

const DAY = 24 * 3600 * 1000;
const ago = (days) => new Date(NOW - days * DAY).toISOString();
const WATCHING = ['continue_watching', 'upcoming_episodes', 'watch_history'];
const sync = (s, items, profileId = 1) => s.db.raw.prepare('INSERT OR REPLACE INTO profile_blobs (profile_id, key, json, updated_at) VALUES (?, \'library_recent\', ?, ?)')
    .run(profileId, JSON.stringify({ items: Object.fromEntries(items.map((i) => [i._id, i])) }), ago(0));
const film = (id, name, days, state, extra = {}) => ({ _id: id, type: 'movie', name, _mtime: ago(days), state: { lastWatched: ago(days), duration: 6000000, ...state }, ...extra });
const play = (over) => ({ profileId: 1, type: 'movie', season: null, episode: null, watchedMs: 0, login: EMAIL, profile: 'Secret Name', device: 'macOS', title: 'Secret.Release.mkv', ...over });

test('watching activity is off until its own switch is on', async (t) => {
    const s = await boot();
    t.after(s.close);
    await s.link();
    for (const name of WATCHING) assert.equal((await s.tool(name)).error, 'not_allowed', name);
    await s.link({ canHistory: true });
    for (const name of WATCHING) assert.equal((await s.tool(name)).isError, false, name);
    assert.equal((await s.http('GET', '/api/mcp/link')).json.link, undefined, 'the settings routes are not for assistants');
});

test('a link made before the switch existed keeps its permissions, with watching off', () => {
    const db = openDb(':memory:', ':memory:');
    db.raw.prepare('INSERT INTO profiles (id, name, created_at) VALUES (1, \'P\', \'x\')').run();
    db.migratePlugin('mcp', MIGRATIONS.slice(0, 1));
    db.raw.prepare('INSERT INTO mcp_links (email, profile_id, can_add, can_download, can_follow, pin_mark, created_at) VALUES (?, 1, 1, 1, 0, \'\', 1)').run(EMAIL);
    db.migratePlugin('mcp', MIGRATIONS);
    const row = db.raw.prepare('SELECT can_add, can_download, can_follow, can_history FROM mcp_links').get();
    assert.deepEqual({ ...row }, { can_add: 1, can_download: 1, can_follow: 0, can_history: 0 });
});

test('continue watching: resume, the next episode, and what has not aired', async (t) => {
    const s = await boot();
    t.after(s.close);
    await s.link({ canHistory: true });
    s.onDisk.episodes.push('tt200:1:2');
    sync(s, [
        film('tt100', 'A Film', 2, { timeOffset: 1800000 }, { removed: true, temp: true }),
        film('tt300', 'Only Saved', 0, { timeOffset: 0 }),
        { _id: 'tt200', type: 'series', name: 'A Show', _mtime: ago(1), state: { lastWatched: ago(1), video_id: 'tt200:1:1', timeOffset: 1, duration: 1320000, flaggedWatched: 1 } },
    ]);
    const { titles } = await s.tool('continue_watching');
    assert.deepEqual(titles.map((x) => [x.imdb_id, x.status]), [['tt200', 'next_episode'], ['tt100', 'resume']]);
    assert.equal(titles[0].season, 1);
    assert.equal(titles[0].episode, 2);
    assert.equal(titles[0].episode_title, 'Two');
    assert.equal(titles[0].on_server, true);
    assert.equal(titles[1].minutes_left, 70);
    assert.equal(titles[1].on_server, false);

    s.clock.t = Date.parse('2026-12-07T12:00:00Z');
    assert.equal((await s.tool('continue_watching')).titles.find((x) => x.imdb_id === 'tt200').status, 'not_aired_yet');
});

test('continue watching: an episode that aired after the last one was finished, even when only the play log knows', async (t) => {
    const s = await boot();
    t.after(s.close);
    await s.link({ canHistory: true });
    sync(s, [{ _id: 'tt200', type: 'series', name: 'A Show', _mtime: ago(1), removed: true, temp: true, state: { lastWatched: '2026-12-10T12:00:00Z', video_id: 'tt200:1:2', timeOffset: 0, duration: 1320000, overallTimeWatched: 2000 } }]);
    s.clock.t = Date.parse('2026-12-20T12:00:00Z');
    assert.deepEqual((await s.tool('continue_watching')).titles, []);
    s.plays.push(play({ metaId: 'tt200', type: 'series', name: 'A Show', season: 1, episode: 2, startedAt: '2026-12-10T12:00:00Z', watchedMs: 1200000, positionMs: 1300000, durationMs: 1320000 }));
    const { titles } = await s.tool('continue_watching');
    assert.deepEqual(titles.map((x) => [x.imdb_id, x.status, x.episode]), [['tt200', 'next_episode', 3]]);
});

test('upcoming episodes come from the profile\'s own shows', async (t) => {
    const s = await boot();
    t.after(s.close);
    await s.link({ canHistory: true });
    assert.deepEqual((await s.tool('upcoming_episodes')).episodes, []);
    sync(s, [{ _id: 'tt200', type: 'series', name: 'A Show', _mtime: ago(0), state: {} }]);
    const { episodes } = await s.tool('upcoming_episodes');
    assert.deepEqual(episodes.map((e) => [e.episode, e.aired, e.on_server]), [[3, false, false]]);
});

test('watch history: real plays only, this profile only, and nothing about files or people', async (t) => {
    const s = await boot();
    t.after(s.close);
    await s.link({ canHistory: true });
    sync(s, [
        film('tt300', 'Only Saved', 0, { timeOffset: 0, overallTimeWatched: 0 }),
        film('tt400', 'Seen On A Phone', 20, { overallTimeWatched: 5400000, flaggedWatched: 1 }, { removed: true, temp: true }),
        // the library already points at the following episode, half an hour into the same sitting
        { _id: 'tt200', type: 'series', name: 'A Show', _mtime: ago(1), state: { lastWatched: new Date(NOW - DAY + 1800000).toISOString(), video_id: 'tt200:1:3', overallTimeWatched: 2000000, timesWatched: 6 } },
    ]);
    sync(s, [film('tt900', 'Someone Else\'s', 0, { overallTimeWatched: 5400000 })], 2);
    s.plays.push(
        play({ metaId: 'tt200', type: 'series', name: 'A Show', season: 1, episode: 2, startedAt: ago(1), watchedMs: 1200000 }),
        play({ metaId: 'tt200', type: 'series', name: 'A Show', season: 1, episode: 1, startedAt: ago(8), watchedMs: 1200000 }),
        play({ metaId: 'lf_7', name: 'Secret.Release.2020', startedAt: ago(0) }),
        play({ profileId: 2, metaId: 'tt901', name: 'Someone Else\'s', startedAt: ago(0) }),
    );

    const res = await s.tool('watch_history');
    assert.deepEqual(res.titles.map((x) => x.imdb_id), ['tt200', 'tt400']);
    assert.deepEqual(res.titles[0].episodes_played, ['S01E02', 'S01E01']);
    assert.equal(res.titles[0].episode, 2);
    assert.equal(res.titles[0].minutes_watched, 40);
    assert.equal(res.titles[1].finished, true);
    assert.ok(!('finished' in res.titles[0]), 'earlier episodes finished says nothing about this one');
    assert.ok(s.asked.length && s.asked.every((id) => id === 1), 'the play log is only asked for the linked profile');
    assert.doesNotMatch(JSON.stringify(res), /Secret|macOS|member@|Someone/);

    assert.deepEqual((await s.tool('watch_history', { days: 7 })).titles.map((x) => x.imdb_id), ['tt200']);
    assert.deepEqual((await s.tool('watch_history', { type: 'movie' })).titles.map((x) => x.imdb_id), ['tt400']);
    assert.deepEqual((await s.tool('watch_history', { query: 'phone' })).titles.map((x) => x.imdb_id), ['tt400']);
    assert.equal((await s.tool('watch_history', { limit: 1 })).total, 2);
});

test('watch history works without the play log', async (t) => {
    const s = await boot({ playLog: false });
    t.after(s.close);
    await s.link({ canHistory: true });
    sync(s, [film('tt100', 'A Film', 1, { overallTimeWatched: 600000 })]);
    assert.deepEqual((await s.tool('watch_history')).titles.map((x) => x.imdb_id), ['tt100']);
});

test('a kids profile sees its own watching, not what the server holds', async (t) => {
    const s = await boot();
    t.after(s.close);
    await s.link({ canHistory: true }, 2);
    sync(s, [film('tt300', 'A Cartoon', 1, { timeOffset: 600000 })], 2);
    const { titles } = await s.tool('continue_watching');
    assert.deepEqual(titles.map((x) => x.imdb_id), ['tt300']);
    assert.ok(!('on_server' in titles[0]));
});
