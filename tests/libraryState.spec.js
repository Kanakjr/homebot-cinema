// Copyright (C) 2017-2026 HomeBot Cinema
// The poster menu's "Add to / Remove from library" and "watched" state, read from this browser's copy of the library.
/* global describe, it, expect, afterEach */

const getLibraryState = require('../src/components/MetaContextMenu/getLibraryState');

const T = (day) => `2026-12-${String(day).padStart(2, '0')}T10:00:00Z`;
const item = (id, day, extra = {}) => ({ _id: id, type: 'movie', removed: false, temp: false, _mtime: T(day), state: {}, ...extra });
const bucket = (...items) => ({ uid: null, items: Object.fromEntries(items.map((i) => [i._id, i])) });

// what ssoManager does: the plain key is the active profile's own
const store = (data, scope = 'p1') => {
    const map = new Map(Object.entries(data).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
    const get = (k) => (map.has(k) ? map.get(k) : null);
    global.window = { ssoScope: scope };
    global.localStorage = {
        get length() { return map.size; },
        key: (i) => [...map.keys()][i],
        getItem: (k) => (k === 'library' || k === 'library_recent' ? get(`${k}:${scope}`) : get(k)),
    };
};

describe('library state in the poster menu', () => {
    afterEach(() => { delete global.window; delete global.localStorage; });

    it('finds a saved title in library_recent, where the core keeps a library of up to 200 titles', () => {
        store({ 'library_recent:p1': bucket(item('tt1', 1), item('tt2', 1, { temp: true, state: { timesWatched: 1 } })) });
        expect(getLibraryState('tt1')).toEqual({ inLibrary: true, watched: false });
        expect(getLibraryState('tt2')).toEqual({ inLibrary: false, watched: true }); // watched, never saved
        expect(getLibraryState('tt9')).toEqual({ inLibrary: false, watched: false });
    });

    it('goes by the newest copy when a title is in both buckets', () => {
        store({ 'library:p1': bucket(item('tt1', 1), item('tt3', 1)), 'library_recent:p1': bucket(item('tt1', 5, { removed: true })) });
        expect(getLibraryState('tt1').inLibrary).toBe(false);
        expect(getLibraryState('tt3').inLibrary).toBe(true);
    });

    it('does not take another profile\'s library for this one', () => {
        store({ 'library_recent:p1': bucket(item('tt1', 1)), 'library:p2': bucket(item('tt7', 1)) });
        expect(getLibraryState('tt7').inLibrary).toBe(false);
    });

    it('matches an episode id to its show, and survives broken storage', () => {
        store({ 'library_recent:p1': bucket(item('tt0000005', 1)), 'library:p1': '{broken' });
        expect(getLibraryState('tt0000005:1:2').inLibrary).toBe(true);
        expect(getLibraryState(null)).toEqual({ inLibrary: false, watched: false });
    });
});
