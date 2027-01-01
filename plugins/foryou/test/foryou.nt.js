'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { openDb } = require('../../../server/db');
const { createTmdb } = require('../../../server/tmdb');
const { fakeCtx } = require('../../../server/plugins/testing');
const { register } = require('../server');
const { buildRows, buildTasteProfile } = require('../server/engine');
const { MIGRATIONS, createStore } = require('../server/store');

function mkFakeTmdb(db, { extraMovies = [], extraTv = [] } = {}) {
    let calls = 0;
    const movieCatalog = [
        { id: 101, title: 'Interstellar Echo', genre_ids: [878, 9648], vote_average: 8.5, vote_count: 14000, release_date: '2019-06-01', poster_path: '/101.jpg', original_language: 'en', overview: 'space time' },
        { id: 102, title: 'Quantum Veil', genre_ids: [878, 53], vote_average: 8.1, vote_count: 2500, release_date: '2021-03-10', poster_path: '/102.jpg', original_language: 'en', overview: 'time loop' },
        { id: 103, title: 'Hidden Signal', genre_ids: [878, 9648], vote_average: 7.7, vote_count: 450, release_date: '2018-08-12', poster_path: '/103.jpg', original_language: 'ko', overview: 'mystery' },
        { id: 104, title: 'Silent Harbor', genre_ids: [18, 9648], vote_average: 7.5, vote_count: 800, release_date: '2017-01-20', poster_path: '/104.jpg', original_language: 'en', overview: 'harbor' },
        { id: 105, title: 'Sunny Pandas', genre_ids: [16, 10751], vote_average: 7.9, vote_count: 5000, release_date: '2022-05-05', poster_path: '/105.jpg', original_language: 'en', overview: 'kids adventure' },
        { id: 106, title: 'Cartoon Explorers', genre_ids: [16, 10751, 35], vote_average: 7.6, vote_count: 2000, release_date: '2023-07-01', poster_path: '/106.jpg', original_language: 'en', overview: 'family fun' },
        { id: 107, title: 'Midnight Slasher', genre_ids: [27, 53], vote_average: 7.2, vote_count: 4000, release_date: '2024-10-31', poster_path: '/107.jpg', original_language: 'en', overview: 'scary' },
        { id: 108, title: 'Toy Castle', genre_ids: [16, 10751], vote_average: 8.0, vote_count: 9000, release_date: '2015-04-04', poster_path: '/108.jpg', original_language: 'en', overview: 'magic castle' },
        ...extraMovies,
    ];
    const tvCatalog = [
        { id: 201, name: 'Dark Orbit', genre_ids: [10765, 9648], vote_average: 8.7, vote_count: 9000, first_air_date: '2020-02-01', poster_path: '/201.jpg', original_language: 'en', overview: 'sci-fi mystery' },
        { id: 202, name: 'Paradox Nine', genre_ids: [10765, 18], vote_average: 8.2, vote_count: 1500, first_air_date: '2022-09-12', poster_path: '/202.jpg', original_language: 'en', overview: 'parallel worlds' },
        { id: 203, name: 'Little Bears', genre_ids: [16, 10762], vote_average: 7.8, vote_count: 600, first_air_date: '2021-01-15', poster_path: '/203.jpg', original_language: 'en', overview: 'kids show' },
        { id: 204, name: 'Animal Tales', genre_ids: [10751, 10762], vote_average: 7.4, vote_count: 350, first_air_date: '2023-03-01', poster_path: '/204.jpg', original_language: 'en', overview: 'animals' },
        { id: 205, name: 'Tiny Builders', genre_ids: [16, 10762], vote_average: 7.9, vote_count: 420, first_air_date: '2024-05-01', poster_path: '/205.jpg', original_language: 'en', overview: 'kids fun' },
        ...extraTv,
    ];
    const imdbByTmdb = new Map([
        ['movie:100', 'tt0000100'],
        ['movie:101', 'tt0000101'],
        ['movie:102', 'tt0000102'],
        ['movie:103', 'tt0000103'],
        ['movie:104', 'tt0000104'],
        ['movie:105', 'tt0000105'],
        ['movie:106', 'tt0000106'],
        ['movie:107', 'tt0000107'],
        ['movie:108', 'tt0000108'],
        ['tv:201', 'tt0000201'],
        ['tv:202', 'tt0000202'],
        ['tv:203', 'tt0000203'],
        ['tv:204', 'tt0000204'],
        ['tv:205', 'tt0000205'],
    ]);
    const tmdbByImdb = new Map([...imdbByTmdb.entries()].map(([k, v]) => {
        const [kind, id] = k.split(':');
        return [v, { kind, id: Number(id) }];
    }));

    const fetchJson = async (p, q = {}) => {
        calls++;
        if (p === '/genre/movie/list') return { genres: [{ id: 878, name: 'Science Fiction' }, { id: 9648, name: 'Mystery' }, { id: 53, name: 'Thriller' }, { id: 18, name: 'Drama' }, { id: 16, name: 'Animation' }, { id: 10751, name: 'Family' }, { id: 35, name: 'Comedy' }, { id: 27, name: 'Horror' }] };
        if (p === '/genre/tv/list') return { genres: [{ id: 10765, name: 'Sci-Fi & Fantasy' }, { id: 9648, name: 'Mystery' }, { id: 18, name: 'Drama' }, { id: 16, name: 'Animation' }, { id: 10751, name: 'Family' }, { id: 10762, name: 'Kids' }] };
        if (p === '/watch/providers/movie') return { results: [] };
        if (p === '/discover/movie') {
            const list = q['certification.lte'] === 'PG'
                ? movieCatalog.filter((m) => m.genre_ids.includes(16) || m.genre_ids.includes(10751))
                : movieCatalog;
            return { page: q.page || 1, total_pages: 1, total_results: list.length, results: list };
        }
        if (p === '/discover/tv') {
            return { page: q.page || 1, total_pages: 1, total_results: tvCatalog.length, results: tvCatalog };
        }
        const ext = /^\/(movie|tv)\/(\d+)\/external_ids$/.exec(p);
        if (ext) return { imdb_id: imdbByTmdb.get(`${ext[1]}:${ext[2]}`) || null };
        const find = /^\/find\/(tt\d+)$/.exec(p);
        if (find) {
            const m = tmdbByImdb.get(find[1]);
            if (!m) return { movie_results: [], tv_results: [] };
            return m.kind === 'tv' ? { movie_results: [], tv_results: [{ id: m.id }] } : { movie_results: [{ id: m.id }], tv_results: [] };
        }
        const det = /^\/(movie|tv)\/(\d+)$/.exec(p);
        if (det) {
            const kind = det[1];
            const id = Number(det[2]);
            if (kind === 'movie' && id === 100) {
                return {
                    title: 'Seed Odyssey',
                    overview: 'A deep sci-fi voyage',
                    release_date: '2018-05-01',
                    vote_average: 8.6,
                    vote_count: 12000,
                    popularity: 80,
                    runtime: 125,
                    original_language: 'en',
                    poster_path: '/100.jpg',
                    backdrop_path: '/100-bg.jpg',
                    genres: [{ id: 878, name: 'Science Fiction' }, { id: 9648, name: 'Mystery' }],
                    keywords: { keywords: [{ id: 9001, name: 'time loop' }, { id: 9002, name: 'space' }] },
                    credits: { crew: [{ id: 700, name: 'Alex Director', job: 'Director' }], cast: [{ id: 800, name: 'Jane Star' }] },
                    recommendations: { results: [movieCatalog[0], movieCatalog[1]] },
                    similar: { results: [movieCatalog[2]] },
                };
            }
            const src = (kind === 'tv' ? tvCatalog : movieCatalog).find((x) => x.id === id) || movieCatalog[0];
            return {
                title: src.title || src.name,
                name: src.name || src.title,
                overview: src.overview || '',
                release_date: src.release_date,
                first_air_date: src.first_air_date,
                vote_average: src.vote_average,
                vote_count: src.vote_count,
                popularity: 50,
                runtime: 98,
                original_language: src.original_language || 'en',
                poster_path: src.poster_path,
                genres: (src.genre_ids || []).map((gid) => ({ id: gid, name: gid === 878 ? 'Science Fiction' : gid === 9648 ? 'Mystery' : gid === 16 ? 'Animation' : gid === 10751 ? 'Family' : gid === 27 ? 'Horror' : 'Drama' })),
                keywords: { keywords: [{ id: 9001, name: 'time loop' }] },
                credits: { crew: [], cast: [] },
                recommendations: { results: [] },
                similar: { results: [] },
            };
        }
        throw new Error('unexpected tmdb call ' + p);
    };
    const tmdb = createTmdb({ raw: db.raw, fetchJson, apiKey: 'test' });
    return { tmdb, callCount: () => calls };
}

test('inactive when TMDB_API_KEY is not configured', () => {
    const db = openDb(':memory:', ':memory:');
    const tmdb = createTmdb({ raw: db.raw, apiKey: '' });
    const { ctx, disabled } = fakeCtx({ id: 'foryou', app: express(), db, services: { tmdb } });
    register(ctx);
    assert.match(disabled(), /TMDB_API_KEY/);
});

test('engine: scores affinity locally, enforces kids mode, excludes watched/dismissed, and diversifies', () => {
    const now = Date.parse('2026-12-01T00:00:00Z');
    const genreByKey = new Map([
        ['movie:878', 'Science Fiction'], ['movie:9648', 'Mystery'], ['movie:53', 'Thriller'],
        ['movie:16', 'Animation'], ['movie:10751', 'Family'], ['movie:27', 'Horror'],
        ['series:10765', 'Sci-Fi & Fantasy'], ['series:10762', 'Kids'],
    ]);
    const seed = {
        id: 'tt0000100', type: 'movie', name: 'Seed Odyssey', year: 2018, poster: '/100.jpg',
        rating: 8.6, votes: 12000, popularity: 80, language: 'en', runtimeMin: 125,
        genres: [{ id: 878, name: 'Science Fiction' }, { id: 9648, name: 'Mystery' }], genreIds: [878, 9648],
        keywords: [{ id: 9001, name: 'time loop' }], directors: [{ id: 700, name: 'Alex Director' }], cast: [],
        recs: ['tt0000101', 'tt0000102'],
    };
    const pool = [
        seed,
        {
            id: 'tt0000101', type: 'movie', name: 'Interstellar Echo', year: 2019, poster: '/101.jpg',
            rating: 8.5, votes: 14000, popularity: 70, language: 'en', runtimeMin: 110,
            genres: [{ id: 878, name: 'Science Fiction' }, { id: 9648, name: 'Mystery' }], genreIds: [878, 9648],
            keywords: [{ id: 9001, name: 'time loop' }], directors: [{ id: 700, name: 'Alex Director' }], cast: [], recs: [],
        },
        {
            id: 'tt0000102', type: 'movie', name: 'Quantum Veil', year: 2021, poster: '/102.jpg',
            rating: 8.1, votes: 2500, popularity: 60, language: 'en', runtimeMin: 95,
            genres: [{ id: 878, name: 'Science Fiction' }, { id: 53, name: 'Thriller' }], genreIds: [878, 53],
            keywords: [{ id: 9001, name: 'time loop' }], directors: [{ id: 701, name: 'Other Dir' }], cast: [], recs: [],
        },
        {
            id: 'tt0000103', type: 'movie', name: 'Hidden Signal', year: 2018, poster: '/103.jpg',
            rating: 7.7, votes: 450, popularity: 40, language: 'ko', runtimeMin: 100,
            genres: [{ id: 878, name: 'Science Fiction' }, { id: 9648, name: 'Mystery' }], genreIds: [878, 9648],
            keywords: [], directors: [{ id: 702, name: 'Kim Dir' }], cast: [], recs: [],
        },
        {
            id: 'tt0000105', type: 'movie', name: 'Sunny Pandas', year: 2022, poster: '/105.jpg',
            rating: 7.9, votes: 5000, popularity: 55, language: 'en', runtimeMin: 92,
            genres: [{ id: 16, name: 'Animation' }, { id: 10751, name: 'Family' }], genreIds: [16, 10751],
            keywords: [], directors: [], cast: [], recs: [], kidSafe: true,
        },
        {
            id: 'tt0000106', type: 'movie', name: 'Cartoon Explorers', year: 2023, poster: '/106.jpg',
            rating: 7.6, votes: 2000, popularity: 50, language: 'en', runtimeMin: 88,
            genres: [{ id: 16, name: 'Animation' }, { id: 10751, name: 'Family' }], genreIds: [16, 10751],
            keywords: [], directors: [], cast: [], recs: [], kidSafe: true,
        },
        {
            id: 'tt0000108', type: 'movie', name: 'Toy Castle', year: 2015, poster: '/108.jpg',
            rating: 8.0, votes: 9000, popularity: 65, language: 'en', runtimeMin: 95,
            genres: [{ id: 16, name: 'Animation' }, { id: 10751, name: 'Family' }], genreIds: [16, 10751],
            keywords: [], directors: [], cast: [], recs: [], kidSafe: true,
        },
        {
            id: 'tt0000107', type: 'movie', name: 'Midnight Slasher', year: 2024, poster: '/107.jpg',
            rating: 7.2, votes: 4000, popularity: 65, language: 'en', runtimeMin: 99,
            genres: [{ id: 27, name: 'Horror' }, { id: 53, name: 'Thriller' }], genreIds: [27, 53],
            keywords: [], directors: [], cast: [], recs: [], kidSafe: false,
        },
    ];
    const titlesById = new Map(pool.map((p) => [p.id, p]));
    const history = [{ id: 'tt0000100', type: 'movie', name: 'Seed Odyssey', lastWatched: now - 3600000, progress: 1, finished: true }];
    const feedbackMap = new Map([['tt0000107', { imdbId: 'tt0000107', type: 'movie', signal: -1, updatedAt: now }]]);

    const adult = buildRows({
        profileName: 'Alex', isKid: false, history, feedbackMap, pool, titlesById,
        onServerSet: new Set(['tt0000103']), genreByKey, scope: 'full', now,
    });
    assert.equal(adult.coldStart, false);
    const top = adult.rows.find((r) => r.id === 'top-picks');
    assert.ok(top);
    assert.ok(!top.items.some((i) => i.id === 'tt0000100'), 'watched seed excluded');
    assert.ok(!top.items.some((i) => i.id === 'tt0000107'), 'dismissed item excluded');
    assert.equal(top.items[0].id, 'tt0000101', 'closest graph + genre + keyword + director match ranks #1');
    assert.ok(top.items[0].reasons.some((r) => r.includes('Seed Odyssey')));
    assert.ok(adult.rows.some((r) => r.id === 'because:tt0000100'), 'Because you watched row generated');

    const kids = buildRows({
        profileName: 'Kiddo', isKid: true, history: [], feedbackMap: new Map(), pool, titlesById,
        onServerSet: new Set(['tt0000107']), genreByKey, scope: 'full', now,
    });
    const kidIds = kids.rows.flatMap((r) => r.items.map((i) => i.id));
    assert.ok(kidIds.includes('tt0000105'));
    assert.ok(!kidIds.includes('tt0000107'), 'horror never shown on kids profile');
    assert.ok(!kidIds.includes('tt0000101'), 'unverified/non-kid-safe adult sci-fi never shown on kids profile');
});

test('saved titles are read from both library buckets: the core keeps a small library entirely in library_recent', () => {
    const db = openDb(':memory:', ':memory:');
    db.raw.prepare('INSERT INTO profiles (id, name, is_kid, created_at) VALUES (1, \'A\', 0, \'2026-01-01\')').run();
    const item = (id, extra = {}) => ({ _id: id, type: 'movie', name: id, removed: false, temp: false, _mtime: '2026-12-01T00:00:00Z', state: {}, ...extra });
    const put = db.raw.prepare('INSERT INTO profile_blobs (profile_id, key, json, updated_at) VALUES (1, ?, ?, ?)');
    const items = { tt1: item('tt1'), tt2: item('tt2', { temp: true }), tt3: item('tt3', { removed: true }), tt4: item('tt4', { type: 'channel' }), 'kitsu:5': item('kitsu:5') };
    put.run('library_recent', JSON.stringify({ uid: null, items }), 's1');
    db.migratePlugin('foryou', MIGRATIONS);
    const store = createStore({ raw: db.raw, kidSafe: () => true });
    assert.deepEqual(store.readSavedItems(1), { saved: [{ id: 'tt1', type: 'movie', name: 'tt1', poster: null, mtime: Date.parse('2026-12-01T00:00:00Z') }], blobStamp: 's1' });
    put.run('library', JSON.stringify({ uid: null, items: { tt6: item('tt6') } }), 's0');
    assert.deepEqual(store.readSavedItems(1).saved.map((s) => s.id).sort(), ['tt1', 'tt6']);
    assert.equal(store.readSavedItems(1).blobStamp, 's0|s1');
});

test('routes: /rows caches per profile, /feedback updates taste & excludes, /refresh rotates, kids profile stays isolated', async () => {
    const db = openDb(':memory:', ':memory:');
    const tmdbMock = mkFakeTmdb(db);
    // Insert adult profile (id=1) and kid profile (id=2)
    db.raw.prepare('INSERT INTO profiles (id, name, is_kid, created_at) VALUES (1, \'Alex\', 0, \'2026-01-01\')').run();
    db.raw.prepare('INSERT INTO profiles (id, name, is_kid, created_at) VALUES (2, \'Junior\', 1, \'2026-01-01\')').run();
    const recent = {
        uid: null,
        items: {
            tt0000100: {
                _id: 'tt0000100', type: 'movie', name: 'Seed Odyssey', poster: '/100.jpg',
                state: { lastWatched: '2026-12-01T10:00:00.000Z', timesWatched: 1, duration: 7000, timeOffset: 6900 },
            },
        },
    };
    db.raw.prepare('INSERT INTO profile_blobs (profile_id, key, json, updated_at) VALUES (1, \'library_recent\', ?, \'2026-12-01\')').run(JSON.stringify(recent));

    const fakeLibrary = {
        imdbIdsOnServer: () => new Set(['tt0000103', 'tt0000104', 'tt0000101']),
        list: () => ({ items: [{ imdbId: 'tt0000103', type: 'movie' }, { imdbId: 'tt0000104', type: 'movie' }, { imdbId: 'tt0000101', type: 'movie' }] }),
    };

    const app = express();
    app.use(express.json());
    let activeProfile = { id: 1, name: 'Alex', is_kid: 0 };
    const { ctx, disabled } = fakeCtx({ id: 'foryou', app, db, services: { tmdb: tmdbMock.tmdb, library: fakeLibrary } });
    // Override requireProfile so test can switch between adult (1) and kid (2)
    const testCtx = Object.create(ctx);
    Object.defineProperty(testCtx, 'auth', {
        value: {
            ...ctx.auth,
            requireProfile: (req, _res, next) => { req.profile = activeProfile; req.login = { email: 'a@example.com', isAdmin: true }; next(); },
        },
    });
    // a day after the watch in the fixture: taste fades with time, so the real clock would change the result
    register(testCtx, { now: () => Date.parse('2026-12-02T10:00:00Z') });
    assert.equal(disabled(), null);

    const srv = app.listen(0, '127.0.0.1');
    await require('node:events').once(srv, 'listening');
    try {
        const base = `http://127.0.0.1:${srv.address().port}`;
        const r1 = await (await fetch(`${base}/api/foryou/rows?scope=full`)).json();
        assert.equal(r1.configured, true);
        assert.equal(r1.coldStart, false);
        assert.ok(r1.rows.length >= 4);
        assert.ok(r1.rows.some((r) => r.id === 'on-server'));

        const callsAfterFirst = tmdbMock.callCount();
        const r2 = await (await fetch(`${base}/api/foryou/rows?scope=full`)).json();
        assert.equal(r2.rows.length, r1.rows.length);
        assert.equal(tmdbMock.callCount(), callsAfterFirst, 'second call served from SQLite cache with 0 TMDB calls');

        // Dismiss tt0000101 and verify it disappears immediately
        const fbRes = await fetch(`${base}/api/foryou/feedback`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ imdbId: 'tt0000101', type: 'movie', signal: -1 }),
        });
        assert.equal(fbRes.status, 200);
        const r3 = await (await fetch(`${base}/api/foryou/rows?scope=board`)).json();
        assert.equal(r3.rows.length, 1);
        assert.equal(r3.rows[0].id, 'top-picks');
        assert.ok(!r3.rows.flatMap((r) => r.items).some((i) => i.id === 'tt0000101'));

        // Bad feedback inputs return 400
        assert.equal((await fetch(`${base}/api/foryou/feedback`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ imdbId: 'bad', type: 'movie', signal: 1 }),
        })).status, 400);

        // Feedback list + title lookup + taste + refresh
        const fbList = await (await fetch(`${base}/api/foryou/feedback`)).json();
        assert.equal(fbList.dismissed.length, 1);
        const titleMeta = await (await fetch(`${base}/api/foryou/title/movie/tt0000102`)).json();
        assert.ok(titleMeta.matchPct >= 62);
        const taste = await (await fetch(`${base}/api/foryou/taste`)).json();
        assert.ok(taste.topGenres.includes('Science Fiction'));
        assert.equal((await fetch(`${base}/api/foryou/refresh`, { method: 'POST' })).status, 200);

        // Switch to Kid profile: horror & non-kid-safe adult titles never appear
        activeProfile = { id: 2, name: 'Junior', is_kid: 1 };
        const kidRows = await (await fetch(`${base}/api/foryou/rows?scope=full`)).json();
        assert.equal(kidRows.profile.isKid, true);
        const kidItemIds = kidRows.rows.flatMap((r) => r.items.map((i) => i.id));
        assert.ok(!kidItemIds.includes('tt0000107'));
        assert.ok(!kidItemIds.includes('tt0000101'));
        assert.ok(kidItemIds.includes('tt0000105'));
    } finally {
        srv.close();
    }
});

test('routes: a saved title is not a watched one, and a title watched without saving is not picked again', async (t) => {
    const db = openDb(':memory:', ':memory:');
    const tmdbMock = mkFakeTmdb(db);
    db.raw.prepare('INSERT INTO profiles (id, name, is_kid, created_at) VALUES (1, \'P\', 0, \'2026-01-01\')').run();
    const stamp = '2026-12-01T10:00:00.000Z';
    const item = (id, name, state, extra = {}) => ({ _id: id, type: 'movie', name, _mtime: stamp, removed: false, temp: false, state: { lastWatched: stamp, duration: 0, ...state }, ...extra });
    const put = db.raw.prepare('INSERT OR REPLACE INTO profile_blobs (profile_id, key, json, updated_at) VALUES (1, \'library_recent\', ?, ?)');
    put.run(JSON.stringify({ items: { tt0000100: item('tt0000100', 'Seed Odyssey', {}) } }), 's1');

    const app = express();
    app.use(express.json());
    const plugins = {};
    const { ctx, disabled } = fakeCtx({ id: 'foryou', app, db, plugins, services: { tmdb: tmdbMock.tmdb, library: { imdbIdsOnServer: () => new Set(), list: () => ({ items: [] }) } } });
    const testCtx = Object.create(ctx);
    Object.defineProperty(testCtx, 'auth', { value: { ...ctx.auth, requireProfile: (req, _res, next) => { req.profile = { id: 1, name: 'P', is_kid: 0 }; next(); } } });
    register(testCtx, { now: () => Date.parse('2026-12-02T10:00:00Z') });
    assert.equal(disabled(), null);
    const srv = app.listen(0, '127.0.0.1');
    await require('node:events').once(srv, 'listening');
    t.after(() => srv.close());
    const rows = async () => (await fetch(`http://127.0.0.1:${srv.address().port}/api/foryou/rows?scope=full`)).json();
    const picked = (res) => new Set(res.rows.flatMap((r) => r.items).map((i) => i.id));

    // only saved: ranked by it, but nothing claims it was watched
    const onlySaved = await rows();
    assert.equal(onlySaved.coldStart, false);
    assert.ok(!onlySaved.rows.some((r) => r.kind === 'because'));
    assert.ok(picked(onlySaved).has('tt0000100'), 'a saved title can still be recommended');

    // the same title watched without saving it
    put.run(JSON.stringify({ items: { tt0000100: item('tt0000100', 'Seed Odyssey', { timesWatched: 1, duration: 7000000, timeOffset: 6900000 }, { removed: true, temp: true }) } }), 's2');
    const watched = await rows();
    assert.ok(watched.rows.some((r) => r.id === 'because:tt0000100'));
    assert.ok(!picked(watched).has('tt0000100'));

    // the library has lost the play, the play log has it; its plugin registers after this one
    const asked = [];
    plugins.nowplaying = { history: { history: ({ profileId }) => {
        asked.push(profileId);
        return { items: [{ metaId: 'tt0000100', type: 'movie', name: 'Seed Odyssey', startedAt: stamp, watchedMs: 6500000, positionMs: 6900000, durationMs: 7000000 }] };
    } } };
    put.run(JSON.stringify({ items: { tt0000100: item('tt0000100', 'Seed Odyssey', { overallTimeWatched: 2000 }, { removed: true, temp: true }) } }), 's3');
    const fromLog = await rows();
    assert.ok(fromLog.rows.some((r) => r.id === 'because:tt0000100'));
    assert.ok(!picked(fromLog).has('tt0000100'));
    assert.deepEqual([...new Set(asked)], [1]);
});

test('a show with finished episodes still counts for, however little of the next one was seen', () => {
    const titlesById = new Map([['tt7', { id: 'tt7', type: 'series', name: 'Long Runner', genres: [{ id: 18, name: 'Drama' }], keywords: [], directors: [], cast: [], recs: [] }]]);
    const now = Date.parse('2026-12-20T00:00:00Z');
    const early = { id: 'tt7', type: 'series', name: 'Long Runner', lastWatched: now - 10 * 86400000, progress: 0.03, finished: false };
    const weight = (entry) => buildTasteProfile({ history: [entry], titlesById, now }).genres.get('g:drama').weight;
    assert.ok(weight({ ...early, everFinished: true }) > 0);
    assert.ok(weight({ ...early, everFinished: false }) < 0, 'something dropped after three minutes still counts against');
});

test('cache rows too old to be served are dropped, so exclude lists do not pile up', () => {
    const db = openDb(':memory:', ':memory:');
    db.migratePlugin('foryou', MIGRATIONS);
    let t = 1_000_000;
    const store = createStore({ raw: db.raw, kidSafe: () => true, now: () => t });
    const keys = () => db.raw.prepare('SELECT cache_key FROM foryou_cache ORDER BY cache_key').all().map((r) => r.cache_key);
    store.setCache('1:0:board:all:0:tt1', 'f', {}, 1000);
    t += 500;
    store.setCache('1:0:board:all:0:tt2', 'f', {}, 1000);
    t += 600;
    store.setCache('1:0:board:all:0:tt3', 'f', {}, 1000);
    assert.deepEqual(keys(), ['1:0:board:all:0:tt2', '1:0:board:all:0:tt3']);
});

test('a row dropped for being too small does not count its titles as already shown', () => {
    const T = (n, rating, genres) => ({ id: `tt000000${n}`, type: 'movie', name: `T${n}`, poster: 'p', rating, votes: 6000, genres, genreIds: [] });
    const drama = [{ id: 18, name: 'Drama' }];
    const { rows } = buildRows({ pool: [T(1, 9, drama), T(2, 9, drama), T(3, 8.5, []), T(4, 8.5, [])] });
    assert.ok(!rows.some((r) => r.id === 'genre:Drama'), 'two titles are too few for a row');
    assert.deepEqual(rows.find((r) => r.id === 'critics').items[0].genres, ['Drama']);
});
