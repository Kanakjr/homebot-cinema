'use strict';
// How two copies of a profile's library are combined (server/profile_library.js): used by POST /api/sync/library and by the
// browser when it loads (src/common/ssoManager.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../db');
const { mergeLibrary, readLibrary, writeLibrary, saveItem, savedItems } = require('../profile_library');

const T = (day) => `2026-12-${String(day).padStart(2, '0')}T10:00:00Z`;
const item = (id, day, extra = {}) => ({ _id: id, name: id, type: 'movie', removed: false, temp: false, _mtime: T(day), state: {}, ...extra });
const bucket = (...items) => ({ uid: null, items: Object.fromEntries(items.map((i) => [i._id, i])) });
const lib = (library, recent) => ({ library, library_recent: recent });

test('a title only one side knows is kept', () => {
    const out = mergeLibrary(lib(null, bucket(item('tt1', 1))), lib(null, bucket(item('tt2', 2))));
    assert.deepEqual(Object.keys(out.library_recent.items).sort(), ['tt1', 'tt2']);
    assert.equal(out.library, null, 'a bucket neither side has stays absent');
});

test('the newer copy of a title wins, whichever side it is on', () => {
    const older = item('tt1', 1, { name: 'older' }), newer = item('tt1', 5, { name: 'newer' });
    assert.equal(mergeLibrary(lib(null, bucket(newer)), lib(null, bucket(older))).library_recent.items.tt1.name, 'newer');
    assert.equal(mergeLibrary(lib(null, bucket(older)), lib(null, bucket(newer))).library_recent.items.tt1.name, 'newer');
});

test('on a tie the incoming copy wins; a copy without a valid _mtime counts as the oldest', () => {
    const a = item('tt1', 1, { name: 'stored' }), b = item('tt1', 1, { name: 'incoming' });
    assert.equal(mergeLibrary(lib(null, bucket(a)), lib(null, bucket(b))).library_recent.items.tt1.name, 'incoming');
    const undated = item('tt1', 1, { name: 'undated', _mtime: undefined });
    assert.equal(mergeLibrary(lib(null, bucket(a)), lib(null, bucket(undated))).library_recent.items.tt1.name, 'stored');
    assert.equal(mergeLibrary(lib(null, bucket(undated)), lib(null, bucket({ ...undated, name: 'incoming' }))).library_recent.items.tt1.name, 'incoming');
});

test('removing a title sticks, and adding it again later brings it back', () => {
    const saved = item('tt1', 1), removed = item('tt1', 2, { removed: true }), again = item('tt1', 3);
    assert.equal(mergeLibrary(lib(null, bucket(saved)), lib(null, bucket(removed))).library_recent.items.tt1.removed, true);
    assert.equal(mergeLibrary(lib(null, bucket(removed)), lib(null, bucket(saved))).library_recent.items.tt1.removed, true, 'an old tab does not undo it');
    assert.equal(mergeLibrary(lib(null, bucket(removed)), lib(null, bucket(again))).library_recent.items.tt1.removed, false);
});

test('a title is in one bucket only: the one its winning copy came from', () => {
    // the core keeps the 200 newest in library_recent and moves the 201st to library without touching _mtime
    const moved = mergeLibrary(lib(bucket(), bucket(item('tt1', 1))), lib(bucket(item('tt1', 1)), bucket(item('tt2', 2))));
    assert.deepEqual(Object.keys(moved.library.items), ['tt1']);
    assert.deepEqual(Object.keys(moved.library_recent.items), ['tt2']);
    // 200 titles or fewer: the core deletes "library" and keeps everything in library_recent
    const small = mergeLibrary(lib(bucket(item('tt1', 1), item('tt3', 1)), null), lib(null, bucket(item('tt1', 4, { removed: true }))));
    assert.deepEqual(Object.keys(small.library.items), ['tt3']);
    assert.equal(small.library_recent.items.tt1.removed, true);
});

test('two copies with the same time on one side: the saved one ("library") wins', () => {
    // POST /api/offline/progress stamps both copies alike, and the one it creates in library_recent is temp (watched, not saved)
    const both = lib(bucket(item('tt1', 3)), bucket(item('tt1', 3, { temp: true })));
    const out = mergeLibrary(both, lib(null, null));
    assert.equal(out.library.items.tt1.temp, false);
    assert.equal(out.library_recent.items.tt1, undefined);
});

test('the uid follows the incoming library, because the core ignores a bucket whose uid is not the profile\'s', () => {
    const stored = lib({ uid: 'old', items: {} }, { uid: 'old', items: {} });
    const out = mergeLibrary(stored, lib(null, bucket(item('tt1', 1))));
    assert.equal(out.library.uid, null);
    assert.equal(out.library_recent.uid, null);
    assert.equal(mergeLibrary(stored, null).library.uid, 'old');
});

test('broken input never throws and never replaces a good copy', () => {
    const good = lib(null, bucket(item('tt1', 1)));
    for (const bad of [null, undefined, 5, 'x', [], {}, lib('x', 7), lib([], { items: null }), lib(null, { items: [1, 2] }), lib(null, { uid: null, items: { tt1: 1, tt2: null, tt3: 'x' } })]) {
        const out = mergeLibrary(good, bad);
        assert.deepEqual(Object.keys(out.library_recent.items), ['tt1'], JSON.stringify(bad));
        assert.equal(mergeLibrary(bad, good).library_recent.items.tt1._mtime, T(1), JSON.stringify(bad));
    }
    const odd = mergeLibrary(good, lib(null, JSON.parse('{"items":{"__proto__":{"_mtime":"2026-12-01T00:00:00Z","polluted":true}}}')));
    assert.equal({}.polluted, undefined);
    assert.equal(odd.library_recent.items.polluted, undefined);
});

test('the inputs are not changed', () => {
    const stored = lib(null, bucket(item('tt1', 1))), incoming = lib(bucket(item('tt1', 2)), null);
    const before = JSON.stringify([stored, incoming]);
    mergeLibrary(stored, incoming);
    assert.equal(JSON.stringify([stored, incoming]), before);
});

test('savedItems: saved titles from both buckets, not the removed or merely watched ones', () => {
    const db = openDb(':memory:', ':memory:');
    db.raw.prepare('INSERT INTO profiles (name, is_kid, created_at) VALUES (\'P\', 0, \'x\')').run();
    assert.deepEqual(savedItems(db.raw, 1), []);
    const put = db.raw.prepare('INSERT INTO profile_blobs (profile_id, key, json, updated_at) VALUES (1, ?, ?, \'x\')');
    put.run('library', JSON.stringify(bucket(item('tt1', 1), item('tt2', 1), item('tt3', 1))));
    put.run('library_recent', JSON.stringify(bucket(item('tt2', 5, { removed: true }), item('tt4', 5), item('tt5', 5, { temp: true }))));
    assert.deepEqual(savedItems(db.raw, 1).map((i) => i._id).sort(), ['tt1', 'tt3', 'tt4'], 'tt2 was removed later');
    db.raw.prepare('UPDATE profile_blobs SET json = \'{broken\' WHERE key = \'library\'').run();
    assert.deepEqual(savedItems(db.raw, 1).map((i) => i._id), ['tt4']);
});

test('saveItem: adds a complete item once, keeps the watch state, and brings back a removed title', () => {
    const db = openDb(':memory:', ':memory:');
    db.raw.prepare('INSERT INTO profiles (name, is_kid, created_at) VALUES (\'P\', 0, \'x\')').run();
    const title = { id: 'tt7', type: 'series', name: 'Show', poster: null };
    const now = Date.parse(T(10));
    assert.equal(saveItem(db.raw, 1, title, now), 'added');
    const made = readLibrary(db.raw, 1).library_recent.items.tt7;
    assert.deepEqual(Object.keys(made).sort(), ['_ctime', '_id', '_mtime', 'behaviorHints', 'name', 'poster', 'posterShape', 'removed', 'state', 'temp', 'type']);
    assert.deepEqual(Object.keys(made.state).sort(), ['duration', 'flaggedWatched', 'lastWatched', 'noNotif', 'overallTimeWatched', 'timeOffset', 'timeWatched', 'timesWatched', 'video_id', 'watched']);
    assert.equal(saveItem(db.raw, 1, title, now + 1000), 'already_saved');

    // removed on a device whose clock runs ahead, with watch progress: saving again must still win
    const gone = { ...made, removed: true, _mtime: T(20), state: { ...made.state, timeOffset: 1234 } };
    writeLibrary(db.raw, 1, { library: null, library_recent: bucket(gone) }, T(20));
    assert.equal(saveItem(db.raw, 1, title, now), 'added');
    const back = readLibrary(db.raw, 1).library_recent.items.tt7;
    assert.equal(back.removed, false);
    assert.equal(back.state.timeOffset, 1234);
    assert.ok(Date.parse(back._mtime) > Date.parse(T(20)));
    assert.deepEqual(savedItems(db.raw, 1).map((i) => i._id), ['tt7']);
});

test('saveItem: a title kept in the "library" bucket is not left there as a second copy', () => {
    const db = openDb(':memory:', ':memory:');
    db.raw.prepare('INSERT INTO profiles (name, is_kid, created_at) VALUES (\'P\', 0, \'x\')').run();
    writeLibrary(db.raw, 1, { library: bucket(item('tt1', 1, { temp: true }), item('tt2', 1)), library_recent: null }, T(1));
    assert.equal(saveItem(db.raw, 1, { id: 'tt1', type: 'movie', name: 'x' }, Date.parse(T(5))), 'added');
    const out = readLibrary(db.raw, 1);
    assert.deepEqual(Object.keys(out.library.items), ['tt2']);
    assert.equal(out.library_recent.items.tt1.temp, false);
});
