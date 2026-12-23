'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseHistory } = require('../watch_history');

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
