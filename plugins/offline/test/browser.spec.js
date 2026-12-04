/* global test, expect, describe */
// Plugin "offline", in a web browser: the download list (ui/browser/model.js), subtitles as WebVTT (ui/browser/vtt.js)
// and the words the buttons use there (ui/logic.js).
const M = require('../ui/browser/model');
const { toVtt, decodeSubtitle, assTime } = require('../ui/browser/vtt');
const L = require('../ui/logic');

const NOW = 1_800_000_000_000;
const fileEntry = (over = {}) => ({ fileId: 70, size: 5000, name: 'Film.mkv', title: 'Film', type: 'movie', libraryId: 7, imdbId: 'tt100', poster: 'https://img.example.com/p.jpg', subLangs: ['hin', 'eng'], subPick: 'hin', ...over });

describe('the browser download list', () => {
    test('entries become items with the Mac app ids', () => {
        const it = M.itemFromEntry(fileEntry(), NOW);
        expect(it).toMatchObject({ id: 'lf_70', fileId: 70, state: 'queued', size: 5000, videoId: 'tt100', subLangs: ['hin', 'eng'], subPick: 'hin', addedAt: NOW });
        const ep = M.itemFromEntry({ fileId: 9, type: 'series', imdbId: 'tt5', season: 1, episode: 2, title: 'Show' });
        expect(ep.videoId).toBe('tt5:1:2');
        const wait = M.itemFromEntry({ server: true, videoId: 'tt5:1:3', title: 'Show', type: 'series', size: 900 }, NOW);
        expect(wait).toMatchObject({ id: 'wv_tt5_1_3', fileId: 0, state: 'waiting', season: 1, episode: 3, size: 900, note: 'Asking the server…' });
        expect(M.itemFromEntry({ server: true, videoId: '../x' })).toBeNull();
        expect(M.itemFromEntry({ fileId: -1 })).toBeNull();
        expect(M.itemFromEntry(fileEntry({ poster: 'javascript:alert(1)', subLangs: ['x1', 'eng', 'eng'], subPick: '<b>' })))
            .toMatchObject({ poster: null, subLangs: ['eng'], subPick: null });
    });

    test('adding: a library file takes its waiting twin\'s place; stopped ones are retried, running ones left alone', () => {
        const list = new Map();
        M.addItems(list, [{ server: true, videoId: 'tt100', title: 'Film', poster: 'https://p', subLangs: ['spa'], subPick: 'spa' }], NOW);
        expect([...list.keys()]).toEqual(['wv_tt100']);
        const ids = M.addItems(list, [fileEntry({ videoId: 'tt100', poster: null, subLangs: [], subPick: null })], NOW + 5);
        expect(ids).toEqual(['lf_70']);
        expect([...list.keys()]).toEqual(['lf_70']);
        expect(list.get('lf_70')).toMatchObject({ addedAt: NOW, poster: 'https://p', subLangs: ['spa'], subPick: 'spa' });

        list.set('lf_70', { ...list.get('lf_70'), state: 'downloading', bytes: 10 });
        expect(M.addItems(list, [fileEntry()], NOW)).toEqual([]);
        list.set('lf_70', { ...list.get('lf_70'), state: 'failed', error: 'x' });
        expect(M.addItems(list, [fileEntry()], NOW)).toEqual(['lf_70']);
        expect(list.get('lf_70')).toMatchObject({ state: 'queued', error: null, bytes: 10 });
    });

    test('the server\'s answers move waiting titles along', () => {
        const list = new Map();
        M.addItems(list, [
            { server: true, videoId: 'tt1:1:1', title: 'Show', type: 'series', subLangs: ['hin'], subPick: 'hin' },
            { server: true, videoId: 'tt1:1:2', title: 'Show', type: 'series' },
            { server: true, videoId: 'tt1:1:3', title: 'Show', type: 'series' },
            { server: true, videoId: 'tt1:1:4', title: 'Show', type: 'series' },
            { server: true, videoId: 'tt1:1:5', title: 'Show', type: 'series' },
        ], NOW);
        const changed = M.applyPoll(list, {
            'tt1:1:1': { state: 'library', entry: { fileId: 11, size: 700, name: 'S01E01.mkv', title: 'Show', type: 'series', season: 1, episode: 1 } },
            'tt1:1:2': { state: 'server', status: 'downloading', progress: 0.426, size: 800 },
            'tt1:1:3': { state: 'searching' },
            'tt1:1:4': { state: 'failed', error: 'No releases found for this yet' },
        }, NOW + 1000);
        expect(changed.sort()).toEqual(['lf_11', 'wv_tt1_1_1', 'wv_tt1_1_2', 'wv_tt1_1_3', 'wv_tt1_1_4', 'wv_tt1_1_5'].sort());
        expect(list.has('wv_tt1_1_1')).toBe(false);
        expect(list.get('lf_11')).toMatchObject({ state: 'queued', videoId: 'tt1:1:1', subLangs: ['hin'], subPick: 'hin', addedAt: NOW });
        expect(list.get('wv_tt1_1_2')).toMatchObject({ note: 'On the server · 42%', size: 800 });
        expect(list.get('wv_tt1_1_3').note).toBe('The server is looking for a release');
        expect(list.get('wv_tt1_1_4')).toMatchObject({ state: 'failed', error: 'No releases found for this yet' });
        expect(list.get('wv_tt1_1_5')).toMatchObject({ state: 'waiting', note: 'Waiting for the server', missingSince: NOW + 1000 });
        // the same answers again change nothing; no answer for ten minutes and it gives up
        expect(M.applyPoll(list, { 'tt1:1:2': { state: 'server', status: 'downloading', progress: 0.426, size: 800 }, 'tt1:1:3': { state: 'searching' } }, NOW + 2000)).toEqual([]);
        M.applyPoll(list, {}, NOW + 1000 + M.GONE_AFTER_MS + 1);
        expect(list.get('wv_tt1_1_5')).toMatchObject({ state: 'failed', error: expect.stringMatching(/no longer has this/) });
    });

    test('what the buttons get, and what comes next', () => {
        const list = new Map();
        M.addItems(list, [fileEntry({ fileId: 1 }), fileEntry({ fileId: 2 })], NOW);
        list.set('lf_2', { ...list.get('lf_2'), addedAt: NOW - 1 });
        expect(M.nextItem(list).id).toBe('lf_2');
        list.set('lf_2', { ...list.get('lf_2'), state: 'paused' });
        expect(M.nextItem(list).id).toBe('lf_1');
        expect(M.summaryOf(list).items[0]).toEqual({ id: 'lf_1', state: 'queued', bytes: 0, size: 5000, error: null, fileId: 1, videoId: 'tt100', note: null });
    });

    test('codec names and space', () => {
        expect(M.codecName('video/mp4; codecs="hvc1.2.4.L150.B0, mp4a.40.2"')).toBe('HEVC 10-bit');
        expect(M.codecName('video/mp4; codecs="hev1.1.6.L120.B0"')).toBe('HEVC');
        expect(M.codecName('video/mp4; codecs="avc1.640029"')).toBe('H.264');
        expect(M.codecName('video/mp4; codecs="av01.0.08M.10"')).toBe('AV1');
        const GB = 1024 ** 3;
        expect(M.spaceProblem({ quota: 10 * GB, usage: 2 * GB }, 4 * GB)).toBeNull();
        expect(M.spaceProblem({ quota: 10 * GB, usage: 7 * GB }, 3 * GB)).toEqual({ free: 3 * GB, needed: 3 * GB });
        expect(M.spaceProblem(null, GB)).toBeNull();
        expect(M.epTag({ season: 1, episode: 2 })).toBe('S01E02');
        expect(M.epTag({ season: null })).toBe('');
    });
});

describe('subtitles as WebVTT', () => {
    test('SubRip', () => {
        const srt = '1\r\n00:00:01,5 --> 00:00:02,000\r\nHello <i>there</i>\r\nsecond line\r\n\r\n2\r\n0:00:03,100 --> 0:00:04,000\r\n{\\an8}Top --> text\r\n\r\n3\r\n00:00:05,000 --> 00:00:06,000\r\n\r\n';
        expect(toVtt(srt)).toBe('WEBVTT\n\n00:00:01.500 --> 00:00:02.000\nHello <i>there</i>\nsecond line\n\n00:00:03.100 --> 00:00:04.000\nTop -> text\n');
    });

    test('ASS/SSA: dialogue lines, without styling', () => {
        const ass = [
            '[Script Info]', 'Title: x', '', '[V4+ Styles]', 'Format: Name, Fontname', 'Style: Default,Arial', '',
            '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
            'Dialogue: 0,0:00:01.50,0:00:02.00,Default,,0,0,0,,{\\i1}Hello{\\i0}, there\\Nnew line',
            'Comment: 0,0:00:03.00,0:00:04.00,Default,,0,0,0,,not shown',
            'Dialogue: 0,0:00:05.00,0:00:06.00,Default,,0,0,0,,{\\pos(1,2)}',
        ].join('\n');
        expect(toVtt(ass)).toBe('WEBVTT\n\n00:00:01.500 --> 00:00:02.000\nHello, there\nnew line\n');
        expect(assTime('1:02:03.4')).toBe('01:02:03.400');
        expect(assTime('nope')).toBeNull();
    });

    test('WebVTT stays as it is; unreadable text gives nothing; old encodings are read', () => {
        expect(toVtt('﻿WEBVTT\n\n00:01.000 --> 00:02.000\nHi\n')).toBe('WEBVTT\n\n00:01.000 --> 00:02.000\nHi\n');
        expect(toVtt('just some text')).toBe('');
        expect(decodeSubtitle(new Uint8Array([0xEF, 0xBB, 0xBF, 0x48, 0x69]))).toBe('Hi');
        expect(decodeSubtitle(new Uint8Array([0x43, 0x61, 0x66, 0xE9]))).toBe('Café');
    });
});

describe('button words', () => {
    test('the Mac app keeps its words; a browser gets its own', () => {
        const fmt = (n) => `${n} B`;
        const W = L.wordsFor({ kind: 'browser' });
        expect(L.wordsFor({ version: 2 })).toBe(L.MAC);
        expect(L.fileLabel({ state: 'done' })).toBe('On Mac ✓');
        expect(L.fileLabel({ state: 'done' }, W)).toBe('Downloaded ✓');
        expect(L.fileTitle(undefined, 9, fmt, W)).toBe('Download to this browser (9 B) to watch without a connection');
        expect(L.fileTitle({ state: 'queued', note: 'Preparing on the server · 40%' }, 9, fmt, W)).toBe('Preparing on the server · 40%. Downloading to this browser. Click to cancel');
        const sum = { total: 1, done: 0, active: 0, stopped: 0, remaining: 10, bytes: 0, size: 10 };
        expect(L.titleLabel({ type: 'movie' }, null, sum, fmt, W)).toBe('⬇ Download · 10 B');
        expect(L.titleLabel({ type: 'series' }, 2, { ...sum, done: 1 }, fmt, W)).toBe('Season 2 downloaded ✓');
        expect(L.videoLabel({ total: 1, done: 0 }, W)).toBe('⬇ Download');
        expect(L.choiceStatus({ total: 1, done: 0, first: { state: 'queued', note: 'Preparing on the server · 5%', bytes: 0 } }, W)).toBe('Preparing on the server · 5%');
        expect(L.choiceStatus({ total: 1, done: 0, first: { state: 'downloading', bytes: 5, size: 10 } }, W)).toBe('Downloading to this browser · 50%');
        expect(L.fetchNote([{ server: true }], W)).toBe('The server gets it first, then it downloads to this browser by itself (keep a Cinema tab open).');
        expect(L.fetchNote([{ server: true }])).toBe('The server gets it first, then it downloads to this Mac by itself (keep the app open).');
    });
});
