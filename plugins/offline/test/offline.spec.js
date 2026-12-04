/* global it, expect, describe */
const plugin = require('../ui');
const { SLOTS } = require('../../../src/plugins/host');
const logic = require('../ui/logic');

const fmt = (b) => `${Math.round(b / 1e6)} MB`;
const movie = {
    id: 3, type: 'movie', title: 'Up', year: 2009, imdbId: 'tt1049413', matched: true, poster: 'https://img.example/up.jpg',
    files: [{ id: 11, size: 2e9, name: 'Up.2009.mkv', resolution: '1080p', codec: 'HEVC', season: null, episode: null }, { id: 12, size: 4e9, name: 'Up.2160p.mkv' }],
};
const show = {
    id: 7, type: 'series', title: 'Dark', year: 2017, imdbId: 'tt5753856', matched: false,
    seasons: [
        { season: 1, episodes: [
            { episode: 1, files: [{ id: 21, size: 1e9, name: 'Dark.S01E01.mkv', season: 1, episode: 1 }, { id: 29, size: 3e9, name: 'Dark.S01E01.4k.mkv', season: 1, episode: 1 }] },
            { episode: 2, files: [{ id: 22, size: 1e9, name: 'Dark.S01E02.mkv', season: 1, episode: 2 }] },
        ] },
        { season: 2, episodes: [{ episode: 1, files: [{ id: 31, size: 1e9, name: 'Dark.S02E01.mkv', season: 2, episode: 1 }] }] },
    ],
};

it('exports only known slots', () => {
    Object.keys(plugin).forEach((k) => expect(SLOTS).toContain(k));
});

describe('desktopOffline', () => {
    it('needs the app API (absent in browsers and older app builds)', () => {
        expect(logic.desktopOffline({})).toBe(null);
        expect(logic.desktopOffline({ cinemaDesktop: {} })).toBe(null);
        expect(logic.desktopOffline({ cinemaDesktop: { offline: { version: 0, add: () => null } } })).toBe(null);
        const api = { version: 1, add: () => null };
        expect(logic.desktopOffline({ cinemaDesktop: { offline: api } })).toBe(api);
    });
});

describe('entries', () => {
    it('sends ids and display text only, never an address', () => {
        const e = logic.entryFor(movie, movie.files[0]);
        expect(e).toEqual({ fileId: 11, size: 2e9, name: 'Up.2009.mkv', title: 'Up', type: 'movie', libraryId: 3, year: 2009,
            imdbId: 'tt1049413', poster: 'https://img.example/up.jpg', resolution: '1080p', codec: 'HEVC' });
        expect(JSON.stringify(e)).not.toMatch(/api\/downloads|stream/);
    });
    it('leaves out the IMDb id of an unmatched title', () => {
        expect(logic.entryFor(show, show.seasons[0].episodes[0].files[0]).imdbId).toBeUndefined();
    });
    it('a movie downloads the file Play uses; a season one file per episode', () => {
        expect(logic.titleEntries(movie).map((e) => e.fileId)).toEqual([11]);
        expect(logic.titleEntries(show, 1).map((e) => e.fileId)).toEqual([21, 22]);
        expect(logic.titleEntries(show, 2).map((e) => [e.season, e.episode])).toEqual([[2, 1]]);
        expect(logic.titleEntries(show, 9)).toEqual([]);
        expect(logic.titleEntries(null)).toEqual([]);
    });
});

describe('labels', () => {
    it('per file', () => {
        expect(logic.fileLabel(undefined)).toBe('Download');
        expect(logic.fileLabel({ state: 'downloading', bytes: 250, size: 1000 })).toBe('25%');
        expect(logic.fileLabel({ state: 'done' })).toBe('On Mac ✓');
        expect(logic.fileLabel({ state: 'failed' })).toBe('Retry');
        expect(logic.fileLabel({ state: 'signin' })).toBe('Resume');
    });
    it('per title', () => {
        const entries = logic.titleEntries(show, 1);
        expect(logic.titleLabel(show, 1, logic.summarize(entries, {}), fmt)).toBe('⬇ Download season 1 · 2000 MB');
        const half = { lf_21: { state: 'done', size: 1e9, bytes: 1e9 }, lf_22: { state: 'downloading', size: 1e9, bytes: 5e8 } };
        expect(logic.titleLabel(show, 1, logic.summarize(entries, half), fmt)).toBe('Downloading 1/2');
        const all = { lf_21: { state: 'done', size: 1e9 }, lf_22: { state: 'done', size: 1e9 } };
        expect(logic.titleLabel(show, 1, logic.summarize(entries, all), fmt)).toBe('Season 1 on Mac ✓');
        const m = logic.titleEntries(movie);
        expect(logic.titleLabel(movie, null, logic.summarize(m, { lf_11: { state: 'downloading', size: 2e9, bytes: 5e8 } }), fmt)).toBe('Downloading 25%');
        expect(logic.titleLabel(movie, null, logic.summarize(m, {}), fmt)).toBe('⬇ Download to Mac · 2000 MB');
    });
});

describe('requests and counts', () => {
    it('asks again only for what is missing or stopped', () => {
        const entries = logic.titleEntries(show, 1);
        expect(logic.toRequest(entries, { lf_21: { state: 'done' }, lf_22: { state: 'failed' } }).map((e) => e.fileId)).toEqual([22]);
        expect(logic.toRequest(entries, { lf_21: { state: 'queued' }, lf_22: { state: 'downloading' } })).toEqual([]);
    });
    it('counts running downloads for the badge', () => {
        expect(logic.activeCount({ a: { state: 'downloading' }, b: { state: 'queued' }, c: { state: 'done' }, d: { state: 'paused' } })).toBe(2);
    });
});
