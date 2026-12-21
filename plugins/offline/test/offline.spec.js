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

describe('any title page (the server gets it first)', () => {
    const NOW = Date.parse('2026-12-04T12:00:00Z');
    const dark = {
        id: 'tt5753856', type: 'series', name: 'Dark', releaseInfo: '2017–2020', poster: 'https://img.example/dark.jpg',
        videos: [
            { id: 'tt5753856:1:2', season: 1, number: 2, released: '2017-12-01T00:00:00Z' },
            { id: 'tt5753856:1:1', season: 1, number: 1, released: '2017-12-01T00:00:00Z' },
            { id: 'tt5753856:1:1', season: 1, number: 1, released: '2017-12-01T00:00:00Z' },
            { id: 'tt5753856:2:1', season: 2, episode: 1, released: new Date('2019-06-21T00:00:00Z') },
            { id: 'tt5753856:2:2', season: 2, number: 2, released: '2027-01-01T00:00:00Z' },
            { id: 'tt5753856:0:1', season: 0, number: 1 },
        ],
    };
    const inception = { id: 'tt1375666', type: 'movie', name: 'Inception', year: 2010, poster: 'https://img.example/i.jpg' };

    it('needs app 0.3.0 (version 2 of its API)', () => {
        expect(logic.desktopOfflineV2({ cinemaDesktop: { offline: { version: 1, add: () => null } } })).toBe(null);
        const api = { version: 2, add: () => null };
        expect(logic.desktopOfflineV2({ cinemaDesktop: { offline: api } })).toBe(api);
    });

    it('saves the profile’s subtitle language and English, and turns that language on', () => {
        expect(logic.subtitlePrefs('hin')).toEqual({ subLangs: ['hin', 'eng'], subPick: 'hin' });
        expect(logic.subtitlePrefs('eng')).toEqual({ subLangs: ['eng'], subPick: 'eng' });
        expect(logic.subtitlePrefs(null)).toEqual({ subLangs: ['eng'], subPick: 'off' });
        expect(logic.subtitlePrefs('x,y')).toEqual({ subLangs: ['eng'], subPick: 'off' });
    });

    it('offers the movie; the open episode and its season; or every season', () => {
        expect(logic.metaChoices(inception, null, NOW)).toEqual([{ key: 'movie', label: 'This movie', videos: [{ id: 'tt1375666', season: null, episode: null }] }]);
        const ep = logic.metaChoices(dark, { id: 'tt5753856:1:2', season: 1, number: 2 }, NOW);
        expect(ep.map((c) => c.label)).toEqual(['This episode · S01E02', 'Season 1 · 2 episodes']);
        expect(ep[1].videos.map((v) => v.id)).toEqual(['tt5753856:1:1', 'tt5753856:1:2']);
        // no episode open: each season with aired episodes (not specials, not ones still to air)
        const all = logic.metaChoices(dark, null, NOW);
        expect(all.map((c) => c.label)).toEqual(['Season 1 · 2 episodes', 'Season 2 · 1 episode']);
        expect(logic.metaChoices({ id: 'kitsu:1', type: 'series' }, null, NOW)).toEqual([]);
        expect(logic.metaChoices({ id: 'tt1', type: 'channel' }, null, NOW)).toEqual([]);
    });

    it('knows where each video is, by video id', () => {
        const states = {
            lf_21: { id: 'lf_21', state: 'done', videoId: 'tt5753856:1:1' },
            wv_tt5753856_1_2: { id: 'wv_tt5753856_1_2', state: 'waiting', videoId: 'tt5753856:1:2', note: 'On the server · 42%' },
            lf_9: { id: 'lf_9', state: 'downloading', bytes: 1, size: 4 },
        };
        const byVid = logic.byVideo(states);
        expect(Object.keys(byVid).sort()).toEqual(['tt5753856:1:1', 'tt5753856:1:2']);
        const season = logic.metaChoices(dark, null, NOW)[0].videos;
        expect(logic.choiceStatus(logic.videoSummary(season, byVid))).toBe('1 on this Mac · 1 waiting for the server');
        const one = logic.videoSummary([season[1]], byVid);
        expect(logic.choiceStatus(one)).toBe('On the server · 42%');
        expect(logic.videoLabel(one)).toBe('Server first…');
        expect(logic.videoLabel(logic.videoSummary([season[0]], byVid))).toBe('On Mac ✓');
        expect(logic.videoLabel(logic.videoSummary([{ id: 'tt9' }], byVid))).toBe('⬇ Download to Mac');
        expect(logic.videoLabel(logic.videoSummary([{ id: 'x' }], { x: { state: 'failed' } }))).toBe('Retry download');
        // asks only for what is not here or on its way (stopped ones again)
        expect(logic.videosToRequest([...season, { id: 'tt5753856:2:1' }], byVid).map((v) => v.id)).toEqual(['tt5753856:2:1']);
        expect(logic.videosToRequest([{ id: 'x' }], { x: { state: 'failed' } })).toHaveLength(1);
    });

    it('asks the server, then hands the app a download or a waiting entry for each video', () => {
        const vids = logic.metaChoices(dark, null, NOW)[0].videos;
        expect(logic.fetchBody(dark, vids, 3)).toEqual({ type: 'series', imdbId: 'tt5753856', title: 'Dark', poster: 'https://img.example/dark.jpg', year: 2017,
            episodes: [[1, 1], [1, 2]], profileId: 3 });
        expect(logic.fetchBody(inception, [{ id: 'tt1375666' }])).toEqual({ type: 'movie', imdbId: 'tt1375666', title: 'Inception', poster: 'https://img.example/i.jpg', year: 2010 });
        const answer = { videos: {
            'tt5753856:1:1': { state: 'library', entry: { fileId: 21, size: 1e9, name: 'Dark.S01E01.mkv', title: 'Dark', type: 'series', season: 1, episode: 1 } },
            'tt5753856:1:2': { state: 'server', status: 'downloading', progress: 0.4, size: 7e8 },
        } };
        const prefs = logic.subtitlePrefs('hin');
        const entries = logic.entriesFromFetch(dark, vids, answer, prefs);
        expect(entries[0]).toEqual({ fileId: 21, size: 1e9, name: 'Dark.S01E01.mkv', title: 'Dark', type: 'series', season: 1, episode: 1,
            videoId: 'tt5753856:1:1', subLangs: ['hin', 'eng'], subPick: 'hin' });
        expect(entries[1]).toEqual({ server: true, videoId: 'tt5753856:1:2', title: 'Dark', type: 'series', year: 2017, poster: 'https://img.example/dark.jpg',
            size: 7e8, subLangs: ['hin', 'eng'], subPick: 'hin' });
        expect(JSON.stringify(entries)).not.toMatch(/api\/downloads|stream/);
        expect(logic.fetchNote(entries)).toBe('1 downloading now. The server gets it first, then it downloads to this Mac by itself (keep the app open).');
        expect(logic.fetchNote([entries[0]])).toBe('Downloading to this Mac');
        expect(logic.fetchNote([entries[1], entries[1]])).toBe('The server gets 2 first, then they download to this Mac by themselves (keep the app open).');
    });
});

describe('each episode in a show\'s list', () => {
    const NOW = Date.parse('2026-12-04T12:00:00Z');
    const show = { id: 'tt12004706', type: 'series' };
    it('only aired episodes of a show with an IMDb id get a button', () => {
        expect(logic.episodeOf(show, { season: 1, episode: 2, released: new Date('2020-04-03') }, NOW)).toEqual({ id: 'tt12004706:1:2', season: 1, episode: 2 });
        expect(logic.episodeOf(show, { season: 2, number: 5, released: '2021-05-20T00:00:00Z' }, NOW)).toEqual({ id: 'tt12004706:2:5', season: 2, episode: 5 });
        expect(logic.episodeOf(show, { season: 5, episode: 1, released: new Date('2026-12-10') }, NOW)).toBeNull();
        expect(logic.episodeOf(show, { season: 0, episode: 1 }, NOW)).toBeNull();
        expect(logic.episodeOf({ id: 'kitsu:1', type: 'series' }, { season: 1, episode: 1 }, NOW)).toBeNull();
        expect(logic.episodeOf({ id: 'tt1', type: 'movie' }, { season: 1, episode: 1 }, NOW)).toBeNull();
        expect(logic.episodeOf(show, null, NOW)).toBeNull();
    });
    it('the button and menu follow the download', () => {
        const W = logic.wordsFor({ kind: 'browser' });
        expect(logic.episodeView(undefined)).toMatchObject({ kind: 'none', click: 'get', menu: 'Download to this Mac' });
        expect(logic.episodeView(undefined, W).menu).toBe('Download to this browser');
        expect(logic.episodeView({ state: 'waiting', note: 'Asking the server…' })).toMatchObject({
            kind: 'waiting', click: 'open', cancel: true, title: 'Asking the server, then it downloads to this Mac by itself',
        });
        expect(logic.episodeView({ state: 'downloading', bytes: 25, size: 100 })).toMatchObject({ kind: 'active', progress: 0.25, title: 'Downloading to this Mac · 25%' });
        expect(logic.episodeView({ state: 'queued', bytes: 0, size: 100, note: 'Preparing on the server · 5%' }, W).title).toBe('Preparing on the server · 5%');
        expect(logic.episodeView({ state: 'done' })).toMatchObject({ kind: 'done', click: 'open', menu: 'On this Mac ✓ · Show downloads' });
        expect(logic.episodeView({ state: 'failed', error: 'No releases found' })).toMatchObject({ kind: 'stopped', click: 'get', menu: 'Retry download', cancel: true });

        const I = logic.wordsFor({ kind: 'ipados' });
        expect(I).toMatchObject({ dl: 'Download to iPad', on: 'On iPad ✓', onHere: 'On this iPad' });
        expect(logic.episodeView(undefined, I).menu).toBe('Download to this iPad');
        expect(logic.episodeView({ state: 'downloading', bytes: 25, size: 100 }, I).title).toBe('Downloading to this iPad · 25%');
        expect(logic.episodeView({ state: 'done' }, I).menu).toBe('On this iPad ✓ · Show downloads');
        expect(logic.wordsFor({ kind: 'mac' })).toBe(logic.MAC);
    });
});
