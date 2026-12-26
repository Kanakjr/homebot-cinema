'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseRelease } = require('../server/parser');

test('parses a 4K HDR movie release', () => {
    const r = parseRelease('Sample.Movie.2025.2160p.WEB-DL.DDP5.1.Atmos.DV.HDR.HEVC-GRP', [2000]);
    assert.equal(r.title, 'Sample Movie');
    assert.equal(r.year, 2025);
    assert.equal(r.type, 'movie');
    assert.equal(r.kind, 'movie');
    assert.equal(r.resolution, '4K');
    assert.equal(r.source, 'WEB-DL');
    assert.equal(r.codec, 'HEVC');
    assert.equal(r.hdr, 'DV');
    assert.ok(r.audio.includes('Atmos'));
    assert.equal(r.isPack, false);
});

test('detects single season pack', () => {
    const r = parseRelease('Great.Show.S02.1080p.WEB-DL.x265-GRP', [5000]);
    assert.equal(r.title, 'Great Show');
    assert.equal(r.type, 'series');
    assert.equal(r.kind, 'pack');
    assert.equal(r.season, 2);
    assert.equal(r.episode, null);
    assert.equal(r.isPack, true);
    assert.equal(r.packLabel, 'S02 Pack');
});

test('detects multi-season complete pack', () => {
    const r = parseRelease('Epic.Series.S01-S04.COMPLETE.1080p.BluRay.x264', [5000]);
    assert.equal(r.title, 'Epic Series');
    assert.equal(r.type, 'series');
    assert.equal(r.kind, 'pack');
    assert.equal(r.season, 1);
    assert.equal(r.seasonEnd, 4);
    assert.equal(r.isPack, true);
    assert.equal(r.isComplete, true);
    assert.equal(r.packLabel, 'S01–S04');
});

test('detects single episode', () => {
    const r = parseRelease('Drama.Show.S01E05.720p.HDTV.x264', [5000]);
    assert.equal(r.title, 'Drama Show');
    assert.equal(r.type, 'series');
    assert.equal(r.kind, 'episode');
    assert.equal(r.season, 1);
    assert.equal(r.episode, 5);
    assert.equal(r.isPack, false);
});

test('detects foreign language movies', () => {
    const r = parseRelease('Cinema.Title.2026.1080p.Hindi.WEB-DL.AAC', [2000]);
    assert.equal(r.title, 'Cinema Title');
    assert.equal(r.year, 2026);
    assert.equal(r.isForeign, true);
    assert.ok(r.languages.includes('Hindi'));
});

test('flags CAM/TS releases even when 1080p is prefixed', () => {
    assert.equal(parseRelease('Sample.Film.2026.1080p.V2.CAM.x264', [2000]).isCam, true);
    assert.equal(parseRelease('Sample.Film.2026.720p.HDCAM.AAC', [2000]).isCam, true);
    assert.equal(parseRelease('Sample.Film.2026.1080p.WEB-DL.x264', [2000]).isCam, false);
});

test('keeps movie classification when an indexer tags both movie and TV categories', () => {
    const r = parseRelease('Sample.Film.Part.Two.2024.1080p.BluRay.x265', [5000, 2000, 2040]);
    assert.equal(r.type, 'movie');
    assert.equal(r.kind, 'movie');
    const ep = parseRelease('Sample.Show.S01E02.1080p.WEB-DL.x265', [5000, 2000]);
    assert.equal(ep.type, 'series');
    assert.equal(ep.kind, 'episode');
});
