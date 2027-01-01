'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const fs = require('fs');
const path = require('path');
const { openDb } = require('../../../server/db');
const { createTmdb } = require('../../../server/tmdb');
const { fakeCtx } = require('../../../server/plugins/testing');
const { register } = require('../server');
const { normalizeBase } = require('../server/base');
const { buildCuratedRows } = require('../server/curated');
const { createIndexer } = require('../server/indexer');

const NOW = Date.parse('2026-12-01T00:00:00Z');
const G = { anime: ['Animation'], crime: ['Crime', 'Mystery'], comedy: ['Comedy'] };

let seq = 1000;
function title(name, genres, extra = {}) {
    seq += 1;
    return {
        id: `tt${String(seq).padStart(7, '0')}`, type: 'series', name, year: 2015, poster: '/p.jpg', rating: 8, votes: 3000,
        popularity: 10, language: 'en', runtimeMin: 40, genres: genres.map((g, i) => ({ id: i + 1, name: g })), genreIds: [],
        keywords: [], directors: [], cast: [], recs: [], ...extra,
    };
}

function world() {
    const anime = Array.from({ length: 30 }, (_, i) => title(`Anime ${i}`, G.anime, { language: 'ja', rating: 7 + (i % 10) / 10 }));
    const crime = Array.from({ length: 30 }, (_, i) => title(`Crime ${i}`, G.crime, { rating: 7 + (i % 10) / 10, type: i % 3 ? 'series' : 'movie' }));
    const comedy = Array.from({ length: 30 }, (_, i) => title(`Comedy ${i}`, G.comedy, { rating: 7 + (i % 10) / 10, type: i % 2 ? 'series' : 'movie' }));
    const hot = Array.from({ length: 6 }, (_, i) => title(`Hot ${i}`, ['Drama'], { year: 2026 }));
    const reality = title('Hot Reality', ['Reality'], { year: 2026 });
    const favourite = title('Favourite Detective', G.crime, { recs: crime.slice(0, 6).map((c) => c.id) });
    const want = title('Wanted Show', G.crime);
    anime.forEach((a, i) => {
        a.keywords = [{ name: 'shonen' }, { name: `arc ${i % 3}` }];
        a.recs = [1, 2, 3, 4, 5].map((n) => anime[(i + n) % anime.length].id);
    });
    const pool = [...anime, ...crime, ...comedy, ...hot, reality, favourite, want];
    const base = normalizeBase({
        answers: { never: ['reality'], trending: 0.2, languages: ['en', 'ja'] },
        lanes: { anime: 0.8, minds: 1, comedy: 0.6 },
        anchors: [{ ...favourite, lane: 'minds' }],
        wants: [want],
    });
    const input = {
        base, pool, titlesById: new Map(pool.map((t) => [t.id, t])), trendingIds: [reality.id, ...hot.map((h) => h.id)],
        genreByKey: new Map(), now: NOW,
    };
    return { input, anime, crime, comedy, hot, reality, favourite, want };
}

const likes = (titles) => new Map(titles.map((t) => [t.id, { imdbId: t.id, type: t.type, signal: 1, updatedAt: NOW }]));
const top = (built) => built.rows.find((r) => r.id === 'top-picks').items;
const share = (items, prefix) => items.filter((i) => i.name.startsWith(prefix)).length;

test('a like or two does not move the page', () => {
    const { input, anime } = world();
    const before = buildCuratedRows(input);
    const after = buildCuratedRows({ ...input, feedbackMap: likes(anime.slice(0, 2)) });
    assert.deepEqual(after.rows.map((r) => r.id), before.rows.map((r) => r.id));
    assert.deepEqual(before.rows.map((r) => r.id), ['top-picks', 'watchlist', 'lane:minds', 'lane:anime', 'lane:comedy']);
    const kept = top(after).slice(0, 10).filter((i) => top(before).slice(0, 10).some((j) => j.id === i.id));
    assert.ok(kept.length >= 8, `only ${kept.length} of the top 10 stayed`);
    assert.ok(Math.abs(share(top(after), 'Anime') - share(top(before), 'Anime')) <= 1);
});

test('many likes shift a lane, within a cap, and never reorder or add rows', () => {
    const { input, anime } = world();
    const before = buildCuratedRows(input);
    // half of them: liked titles leave Top Picks, so there must be others left to take the bigger share
    const after = buildCuratedRows({ ...input, feedbackMap: likes(anime.slice(0, 15)) });
    assert.deepEqual(after.rows.map((r) => r.id), before.rows.map((r) => r.id));
    assert.ok(share(top(after), 'Anime') > share(top(before), 'Anime'));
    assert.ok(share(top(after), 'Crime') >= 4, 'the strongest taste stays strong');
});

test('a liked title stays out of top picks', () => {
    const { input, anime } = world();
    const first = top(buildCuratedRows(input))[0];
    const liked = [...anime, ...input.pool].find((t) => t.id === first.id);
    assert.ok(!top(buildCuratedRows({ ...input, feedbackMap: likes([liked]) })).some((i) => i.id === first.id));
});

test('top picks: one in five is trending, skips apply to it, favourites and the watchlist are kept out', () => {
    const { input, favourite, want } = world();
    const built = buildCuratedRows(input);
    const items = top(built);
    assert.equal(items.length, 20);
    assert.deepEqual(items.map((i, n) => (i.name.startsWith('Hot') ? n + 1 : 0)).filter(Boolean), [5, 10, 15, 20]);
    const all = built.rows.flatMap((r) => r.items.map((i) => i.name));
    assert.ok(!all.includes('Hot Reality'));
    assert.ok(!all.includes(favourite.name), 'a favourite has been seen');
    assert.deepEqual(built.rows.find((r) => r.id === 'watchlist').items.map((i) => i.id), [want.id]);
    assert.equal(all.length, new Set(all).size, 'no title twice on the page');
});

test('the Hindi rows show what is popular now, however few votes; only Top Picks skips what is already known', () => {
    const { input } = world();
    const hi = (name, extra) => title(name, G.crime, { language: 'hi', votes: 9, rating: 6, year: 2026, ...extra });
    const favourite = hi('Hindi Favourite');
    const wanted = hi('Hindi Wanted', { type: 'movie' });
    const fresh = hi('Hindi New');
    const hidden = hi('Hindi Hidden');
    const seen = hi('Hindi Seen Film', { type: 'movie' });
    const romance = title('Hindi Romance', ['Comedy', 'Romance'], { language: 'hi', year: 2026 });
    const all = [favourite, wanted, fresh, hidden, seen, romance];
    const base = normalizeBase({
        answers: { never: ['romance'] }, lanes: { minds: 1, hindi: 0.4 }, anchors: [favourite], wants: [wanted],
    });
    const run = (extra) => buildCuratedRows({
        ...input, base, trendingIds: [], titlesById: new Map([...input.titlesById, ...all.map((t) => [t.id, t])]),
        hot: all.map((t) => ({ id: t.id, on: 'Netflix' })),
        feedbackMap: new Map([[hidden.id, { imdbId: hidden.id, signal: -1, updatedAt: NOW }]]),
        history: [{ id: seen.id, type: 'movie', finished: true, progress: 1, lastWatched: NOW }], ...extra,
    });
    const built = run();
    const row = (b, id) => b.rows.find((r) => r.id === `lane:hindi-${id}`);
    assert.equal(row(built, 'series').title, 'Trending Hindi TV');
    assert.deepEqual(row(built, 'series').items.map((i) => i.name), ['Hindi Favourite', 'Hindi New']);
    assert.deepEqual(row(built, 'movies').items.map((i) => i.name), ['Hindi Wanted']);
    assert.equal(row(built, 'series').items[0].reasons[0], 'Trending on Netflix');
    assert.equal(row(built, 'horror'), undefined);
    assert.deepEqual(built.rows.slice(0, 3).map((r) => r.id), ['top-picks', 'lane:hindi-series', 'lane:hindi-movies']);
    assert.deepEqual(top(built).filter((i) => i.language === 'hi').map((i) => i.name), ['Hindi New']);
    assert.ok(built.rows.filter((r) => r.id === 'lane:minds').every((r) => r.items.every((i) => i.language !== 'hi')));
    assert.equal(row(run({ typeFilter: 'movie' }), 'series'), undefined);
});

test('Hindi & Indian horror needs both tastes, takes any Indian language and keeps out of Top Picks', () => {
    const { input } = world();
    const hi = title('Hindi Ghost', ['Horror'], { type: 'movie', language: 'hi', votes: 4, rating: 4.8, year: 2025 });
    const ml = title('Malayalam Ghost', ['Horror'], { type: 'movie', language: 'ml', votes: 40, rating: 7.4, year: 2024 });
    const hot = [hi, ml].map((t) => ({ id: t.id, on: 'ZEE5', horror: true }));
    const run = (answers, lanes = { hindi: 0.4, horror: 0.7 }) => buildCuratedRows({
        ...input, base: normalizeBase({ answers, lanes }), trendingIds: [], hot,
        titlesById: new Map([...input.titlesById, [hi.id, hi], [ml.id, ml]]),
    });
    const built = run({});
    const row = built.rows.find((r) => r.id === 'lane:hindi-horror');
    assert.deepEqual(row.items.map((i) => i.name), ['Hindi Ghost', 'Malayalam Ghost']);
    assert.equal(row.items[0].reasons[0], 'Streaming on ZEE5');
    const topItems = built.rows.find((r) => r.id === 'top-picks')?.items || [];
    assert.ok(!topItems.some((i) => i.id === hi.id || i.id === ml.id));
    for (const other of [run({ never: ['horror'] }), run({}, { hindi: 0.4 })]) {
        assert.ok(!other.rows.some((r) => r.id === 'lane:hindi-horror'));
    }
});

test('horror is fetched only for a profile that wants it, two Hindi to one other Indian title', async () => {
    const item = (n, type) => ({ id: `tt${n}`, type, tmdbId: n, name: `tt${n}`, genreIds: [], popularity: 100 - n });
    const tmdb = {
        options: async () => ({ genres: { movie: [], series: [] } }),
        discover: async (q) => {
            const horror = (q.genres || []).includes('Horror');
            if (horror) return { items: q.lang === 'hi' ? [item(10, 'movie'), item(11, 'movie'), item(12, 'movie')] : q.lang === 'ml' ? [item(20, 'movie')] : [] };
            return { items: [] };
        },
        details: async () => ({ episodes: 8 }),
        trending: async () => ({ items: [] }),
    };
    const primedFor = async (lanes) => {
        let primed = null;
        const store = {
            getBase: () => ({ base: normalizeBase({ lanes }), primed: {}, updatedAt: 1 }),
            getTitles: () => new Map(), upsertBasicItems: () => null, upsertRichTitle: () => null,
            getTrending: () => ({ ids: [], fetchedAt: 0 }), setTrending: () => null,
            setPrimed: (id, stamp, value) => { primed = value; },
        };
        await createIndexer({ tmdb: { ...tmdb, discover: async (q) => (lanes.horror || !(q.genres || []).includes('Horror') ? tmdb.discover(q) : assert.fail('horror asked')) }, store, now: () => NOW }).primeProfile(1);
        return primed;
    };
    assert.deepEqual((await primedFor({ hindi: 0.4 })).hot, []);
    const primed = await primedFor({ hindi: 0.4, horror: 0.7 });
    assert.deepEqual(primed.hot.filter((h) => h.horror).map((h) => h.id), ['tt10', 'tt11', 'tt20', 'tt12']);
});

test('the Hindi list takes turns between series and films, names the service and leaves daily soaps out', async () => {
    const item = (id, type) => ({ id, type, tmdbId: Number(id.slice(2)), name: id, genreIds: [] });
    const asked = [];
    const tmdb = {
        options: async () => ({ genres: { movie: [], series: [] } }),
        discover: async (q) => {
            asked.push(q);
            const items = q.type === 'series' ? [item('tt1', 'series'), item('tt2', 'series')] : [item('tt3', 'movie')];
            return { items: q.providers && q.providers.length === 1 && q.providers[0] !== 8 ? [] : items };
        },
        details: async (kind, tmdbId) => ({ episodes: tmdbId === 2 ? 900 : 12 }),
        trending: async () => ({ items: [] }),
    };
    let primed = null;
    const store = {
        getBase: () => ({ base: normalizeBase({ lanes: { hindi: 0.4 } }), primed: {}, updatedAt: 1 }),
        getTitles: () => new Map(), upsertBasicItems: () => null, upsertRichTitle: () => null,
        getTrending: () => ({ ids: [], fetchedAt: 0 }), setTrending: () => null,
        setPrimed: (id, stamp, value) => { primed = value; },
    };
    await createIndexer({ tmdb, store, now: () => NOW }).primeProfile(1);
    assert.deepEqual(primed.hot, [{ id: 'tt1', on: 'Netflix' }, { id: 'tt3', on: 'Netflix' }]);
    assert.deepEqual([asked[0].airedFrom, asked[0].airedTo, asked[1].dateFrom], ['2024-06-14', '2026-12-01', '2024-12-01']);
});

test('normalizeBase drops junk and keeps defaults', () => {
    const base = normalizeBase({ answers: { trending: 9, evening: 'x', never: ['reality', 'nope'] }, lanes: { minds: 5, bogus: 1 }, anchors: [{ id: 'bad' }] });
    assert.equal(base.answers.trending, 0.2);
    assert.equal(base.answers.evening, 'mix');
    assert.deepEqual(base.answers.never, ['reality']);
    assert.deepEqual(base.lanes, { minds: 1 });
    assert.deepEqual(base.anchors, []);
});

test('routes: the base is per profile, loads a seed file once, and is not offered to kids', async () => {
    const db = openDb(':memory:', ':memory:');
    const fetchJson = async (p) => (p.startsWith('/genre/') ? { genres: [] } : { results: [], movie_results: [], tv_results: [] });
    const tmdb = createTmdb({ raw: db.raw, fetchJson, apiKey: 'test' });
    db.raw.prepare('INSERT INTO profiles (id, name, is_kid, created_at) VALUES (1, \'A\', 0, \'2026-01-01\'), (2, \'B\', 0, \'2026-01-01\'), (3, \'K\', 1, \'2026-01-01\')').run();
    const app = express();
    app.use(express.json());
    let active = { id: 1, name: 'A', is_kid: 0 };
    const { ctx, dataPath } = fakeCtx({ id: 'foryou', app, db, services: { tmdb } });
    const testCtx = Object.create(ctx);
    Object.defineProperty(testCtx, 'auth', { value: { ...ctx.auth, requireProfile: (req, _res, next) => { req.profile = active; next(); } } });
    const { indexer } = register(testCtx);
    const seed = path.join(dataPath, 'plugin-data', 'foryou', 'base-profile-1.json');
    fs.mkdirSync(path.dirname(seed), { recursive: true });
    fs.writeFileSync(seed, JSON.stringify({ lanes: { minds: 1 } }));

    const srv = app.listen(0, '127.0.0.1');
    await require('node:events').once(srv, 'listening');
    try {
        const url = `http://127.0.0.1:${srv.address().port}/api/foryou/base`;
        const get = async () => (await fetch(url)).json();
        const put = (base) => fetch(url, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ base }) });

        assert.deepEqual((await get()).base.lanes, { minds: 1 });
        assert.ok(!fs.existsSync(seed) && fs.existsSync(`${seed}.imported`));
        active = { id: 2, name: 'B', is_kid: 0 };
        assert.equal((await get()).base, null);
        assert.equal((await put({ lanes: { comedy: 1 } })).status, 200);
        const rows = async () => (await fetch(url.replace('/base', '/rows?scope=full'))).json();
        await indexer.primeProfile(2);
        assert.equal((await rows()).building, false);
        // a day later the index is refreshed behind the page, without telling it to reload
        db.raw.prepare('UPDATE foryou_base SET primed_at = 1 WHERE profile_id = 2').run();
        assert.equal((await rows()).building, false);
        await indexer.primeProfile(2);
        assert.deepEqual((await get()).base.lanes, { comedy: 1 });
        active = { id: 1, name: 'A', is_kid: 0 };
        assert.deepEqual((await get()).base.lanes, { minds: 1 });
        active = { id: 3, name: 'K', is_kid: 1 };
        assert.equal((await fetch(url)).status, 403);
        assert.equal((await put({ lanes: { horror: 1 } })).status, 403);
    } finally {
        srv.close();
    }
});
