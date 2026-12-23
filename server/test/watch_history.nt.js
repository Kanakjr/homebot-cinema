'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseHistory, mergePlays, profilePlays } = require('../watch_history');

const at = (day) => `2026-12-${String(day).padStart(2, '0')}T12:00:00.000Z`;
const item = (id, state, extra = {}) => ({ _id: id, type: 'movie', name: id, _mtime: at(1), state: { lastWatched: at(1), ...state }, ...extra });

test('playedOnly: a saved, never played title is not history; a title watched without saving it is', () => {
    const buckets = [{ items: {
        // what saving a title writes: a date, and nothing that says it was played
        tt1: item('tt1', { lastWatched: at(9), timeOffset: 0, timeWatched: 0, overallTimeWatched: 0, timesWatched: 0, flaggedWatched: 0 }),
        tt2: item('tt2', { lastWatched: at(8), timeOffset: 1, overallTimeWatched: 5000 }),
        tt3: item('tt3', { lastWatched: at(7), overallTimeWatched: 600000 }),
        tt4: item('tt4', { lastWatched: at(6), timeOffset: 90000 }, { removed: true, temp: true }),
        tt5: item('tt5', { lastWatched: at(5), flaggedWatched: 1 }),
        tt6: item('tt6', { lastWatched: at(4), timeOffset: 90000 }, { removed: true, temp: false }),
    } }];
    assert.deepEqual(parseHistory(buckets, 40, { playedOnly: true }).map((h) => h.id), ['tt3', 'tt4', 'tt5']);
    // the default is unchanged: Drive tiering decides about files from it
    assert.deepEqual(parseHistory(buckets).map((h) => h.id), ['tt1', 'tt2', 'tt3', 'tt5']);
});

test('finished is about the episode in hand; a show keeps its earlier ones in everFinished', () => {
    const show = (state) => parseHistory([{ items: { tt1: item('tt1', { duration: 1000000, timesWatched: 7, overallTimeWatched: 9000000, ...state }, { type: 'series' }) } }])[0];
    const early = show({ timeOffset: 30000, flaggedWatched: 0 });
    assert.deepEqual([early.finished, early.everFinished], [false, true]);
    assert.equal(show({ timeOffset: 0, flaggedWatched: 1 }).finished, true);
    assert.equal(show({ timeOffset: 950000, flaggedWatched: 0 }).finished, true);
    // a film watched once stays finished on a rewatch
    assert.equal(parseHistory([{ items: { tt2: item('tt2', { duration: 1000000, timeOffset: 30000, timesWatched: 1 }) } }])[0].finished, true);
});

const play = (metaId, day, over = {}) => ({ metaId, type: 'movie', name: `name ${metaId}`, startedAt: at(day), season: null, episode: null, watchedMs: 600000, positionMs: 600000, durationMs: 6000000, ...over });
const episode = (day, number, over) => play('tt9', day, { type: 'series', season: 2, episode: number, durationMs: 1000000, ...over });

test('the play log keeps what the synced library lost', () => {
    const buckets = [{ items: {
        // reset by core: two seconds of play are left of hours
        tt9: item('tt9', { lastWatched: at(5), overallTimeWatched: 2000 }, { type: 'series', removed: true, temp: true }),
        tt2: item('tt2', { lastWatched: at(20), overallTimeWatched: 600000 }),
    } }];
    const plays = [episode(5, 8, { watchedMs: 900000, positionMs: 980000 }), episode(3, 7, { watchedMs: 100000, positionMs: 100000 }), play('tt2', 4)];
    const [film, show] = parseHistory(buckets, 40, { playedOnly: true, plays });
    assert.deepEqual([film.id, film.lastWatched], ['tt2', Date.parse(at(20))], 'a much later library date is a play the log does not have');
    assert.deepEqual([show.id, show.season, show.episode, show.finished, show.everFinished], ['tt9', 2, 8, true, true]);
    assert.deepEqual(show.episodes.map((e) => e.episode), [8, 7]);
    assert.equal(show.watchedMs, 1000000);
    assert.deepEqual(parseHistory(buckets, 1, { playedOnly: true, plays }).map((h) => h.id), ['tt2'], 'merged first, then cut');
});

test('play log rows: sittings add up, and only titles with an IMDb id count', () => {
    const half = { watchedMs: 2500000, positionMs: 2500000 };
    assert.equal(mergePlays([], [play('tt3', 2, half)])[0].finished, false);
    assert.equal(mergePlays([], [play('tt3', 2, half), play('tt3', 1, half)])[0].finished, true);
    assert.deepEqual(mergePlays([], [play('lf_7', 1), play('tt5', 1, { type: 'tv' }), play('tt6', 1, { startedAt: 'never' })]), []);
});

test('profilePlays asks for one profile only, and is empty without the plugin', () => {
    const asked = [];
    const nowplaying = { history: { history: (q) => { asked.push(q.profileId); return { items: ['row'] }; } } };
    assert.deepEqual(profilePlays(nowplaying, 3), ['row']);
    for (const none of [undefined, null, '3']) assert.deepEqual(profilePlays(nowplaying, none), []);
    assert.deepEqual(profilePlays(undefined, 3), []);
    assert.deepEqual(asked, [3]);
});
