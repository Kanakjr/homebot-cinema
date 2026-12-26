'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { openDb } = require('../../../server/db');
const { createChartsClient, parseChartHtml, parseChartsConfig, parseSizeBytes, extractMagnetFromHtml } = require('../server/charts');

test('parses generic chart HTML rows with seeds, leeches, size, and detail link', () => {
    const html = `
        <table>
            <thead><tr><th>Name</th><th>SE</th><th>LE</th><th>Time</th><th>Size</th></tr></thead>
            <tbody>
                <tr>
                    <td class="coll-1 name"><a href="/sub/54/0/"><i></i></a><a href="/torrent/123/Example-Movie-2026-1080p-WEB-DL/">Example.Movie.2026.1080p.WEB-DL</a></td>
                    <td class="coll-2 seeds">1420</td>
                    <td class="coll-3 leeches">380</td>
                    <td class="coll-date">Dec. 20th '26</td>
                    <td class="coll-4 size mob-vip">3.4 GB</td>
                </tr>
            </tbody>
        </table>
    `;
    const items = parseChartHtml(html, { chartUrl: 'https://example.org/popular-movies-week', type: 'movie', indexerLabel: 'ChartA' });
    assert.equal(items.length, 1);
    assert.equal(items[0].parsed.title, 'Example Movie');
    assert.equal(items[0].parsed.year, 2026);
    assert.equal(items[0].seeders, 1420);
    assert.equal(items[0].leechers, 380);
    assert.equal(items[0].infoUrl, 'https://example.org/torrent/123/Example-Movie-2026-1080p-WEB-DL/');
    assert.equal(items[0].size, 3400000000);
});

test('extracts magnet link and parses size strings', () => {
    const html = `<a href="magnet:?xt=urn:btih:${'a'.repeat(40)}&amp;dn=Example">Magnet</a>`;
    assert.equal(extractMagnetFromHtml(html), `magnet:?xt=urn:btih:${'a'.repeat(40)}&dn=Example`);
    assert.equal(parseSizeBytes('918.3 MB'), 918300000);
    assert.equal(parseSizeBytes('2.5 GB'), 2500000000);
});

test('validates operator chart config JSON', () => {
    const cfg = parseChartsConfig(JSON.stringify([
        { id: 'movies_popular', label: 'Popular Movies', url: 'https://example.org/movies', urls: ['https://example.org/movies', 'https://example.org/top'], type: 'movie' },
        { id: 'bad', url: 'javascript:alert(1)' },
    ]));
    assert.equal(cfg.length, 1);
    assert.equal(cfg[0].id, 'movies_popular');
    assert.deepEqual(cfg[0].extraUrls, ['https://example.org/top']);
});

test('persists resolved magnets in SQLite across client instances', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'torrents-charts-'));
    try {
        const db = openDb(tmp);
        db.migratePlugin('torrents', [
            'CREATE TABLE IF NOT EXISTS torrents_magnets (info_url TEXT PRIMARY KEY, magnet_url TEXT NOT NULL, info_hash TEXT, resolved_at INTEGER NOT NULL);',
        ]);
        const cfg = JSON.stringify([{ id: 'movies_popular', label: 'Popular', url: 'https://example.org/m', type: 'movie' }]);
        const c1 = createChartsClient({ chartsJson: cfg, raw: db.raw });
        const mag = `magnet:?xt=urn:btih:${'f'.repeat(40)}&dn=Test`;
        c1.cacheMagnet('https://example.org/torrent/1/', mag);

        const c2 = createChartsClient({ chartsJson: cfg, raw: db.raw });
        assert.equal(c2.getCachedMagnet('https://example.org/torrent/1/'), mag);
        db.close();
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});
