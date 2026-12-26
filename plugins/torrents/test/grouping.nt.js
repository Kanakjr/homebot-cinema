'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeResult, dedupeReleases, groupByTitle, sortReleases } = require('../server/grouping');
const { dedupeEnrichedGroups } = require('../server/trending');

const HASH_A = 'a'.repeat(40);
const HASH_B = 'b'.repeat(40);
const HASH_C = 'c'.repeat(40);

test('deduplicates identical infoHashes keeping highest seeders and magnet link', () => {
    const r1 = normalizeResult({ title: 'Movie.One.2025.1080p.WEB-DL', indexer: 'IndexerA', seeders: 20, leechers: 5, infoHash: HASH_A, magnetUrl: `magnet:?xt=urn:btih:${HASH_A}` });
    const r2 = normalizeResult({ title: 'Movie.One.2025.1080p.WEB-DL', indexer: 'IndexerB', seeders: 80, leechers: 12, infoHash: HASH_A });
    const out = dedupeReleases([r1, r2]);
    assert.equal(out.length, 1);
    assert.equal(out[0].seeders, 80);
    assert.equal(out[0].magnetUrl, `magnet:?xt=urn:btih:${HASH_A}`);
});

test('groups releases by title and orders by swarm score', () => {
    const items = [
        normalizeResult({ title: 'Quiet.Film.2025.1080p.WEB-DL', indexer: 'IndexerA', seeders: 15, leechers: 2, infoHash: HASH_A, categories: [{ id: 2000 }] }),
        normalizeResult({ title: 'Hot.Show.S01.1080p.WEB-DL', indexer: 'IndexerA', seeders: 400, leechers: 90, infoHash: HASH_B, categories: [{ id: 5000 }] }),
        normalizeResult({ title: 'Hot.Show.S01.720p.WEB-DL', indexer: 'IndexerB', seeders: 120, leechers: 25, infoHash: HASH_C, categories: [{ id: 5000 }] }),
    ];
    const groups = groupByTitle(items, { minSeeders: 1 });
    assert.equal(groups.length, 2);
    assert.equal(groups[0].title, 'Hot Show');
    assert.equal(groups[0].releaseCount, 2);
    assert.equal(groups[0].hasPack, true);
    assert.equal(groups[0].totalSeeders, 520);
    assert.equal(groups[1].title, 'Quiet Film');
});

test('sorts individual releases by seeders and size', () => {
    const r1 = normalizeResult({ title: 'A.2025.1080p', seeders: 10, size: 5e9 });
    const r2 = normalizeResult({ title: 'B.2025.4K', seeders: 90, size: 2e9 });
    assert.equal(sortReleases([r1, r2], 'seeders')[0].title, 'B.2025.4K');
    assert.equal(sortReleases([r1, r2], 'size')[0].title, 'A.2025.1080p');
});

test('dedupeEnrichedGroups merges duplicate cards sharing the same IMDb ID', () => {
    const merged = dedupeEnrichedGroups([
        { key: 'a', type: 'series', title: 'Show A', displayTitle: 'Show A', imdbId: 'tt1111111', poster: 'p1', maxSeeders: 100, releaseCount: 1, releases: [{ infoHash: HASH_A, seeders: 100, leechers: 10 }] },
        { key: 'b', type: 'series', title: 'Show A S01', displayTitle: 'Show A', imdbId: 'tt1111111', poster: 'p1', maxSeeders: 250, releaseCount: 1, hasPack: true, releases: [{ infoHash: HASH_B, seeders: 250, leechers: 30 }] },
    ]);
    assert.equal(merged.length, 1);
    assert.equal(merged[0].maxSeeders, 250);
    assert.equal(merged[0].hasPack, true);
    assert.equal(merged[0].releaseCount, 2);
});
