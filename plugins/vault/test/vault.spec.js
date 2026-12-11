// Copyright (C) 2017-2026 HomeBot Cinema
/* global describe, it, expect, jest */

jest.mock('stremio/common/serverApi', () => require('../../../src/common/serverApi'), { virtual: true });

const L = require('../ui/logic');
const V = require('../ui/vaultState');
const { isPrivatePlayback } = require('../../../src/common/privatePlayback');
const host = require('../../../src/plugins/host');
const vault = require('../ui');

describe('vault ui logic', () => {
    it('breadcrumbs for a nested folder', () => {
        expect(L.crumbs('Trips/2024')).toEqual([
            { name: 'Locked folder', path: '' }, { name: 'Trips', path: 'Trips' }, { name: '2024', path: 'Trips/2024' },
        ]);
        expect(L.crumbs('')).toEqual([{ name: 'Locked folder', path: '' }]);
    });
    it('durations and resolution badges', () => {
        expect(L.duration(75000)).toBe('1:15');
        expect(L.duration(3725000)).toBe('1:02:05');
        expect(L.duration(null)).toBe('');
        expect(L.formatTotalDuration(5040000)).toBe('1h 24m');
        expect(L.formatTotalDuration(180000)).toBe('3m');
        expect(L.formatResolution(3840, 2160)).toBe('4K');
        expect(L.formatResolution(1920, 1080)).toBe('1080p');
        expect(L.formatResolution(1280, 720)).toBe('720p');
        expect(L.formatBitrate(5200000)).toBe('5.2 Mbps');
    });
    it('reads the file id and grant from a Locked folder stream URL only', () => {
        expect(L.parseVaultStream('https://x.example/api/vault/stream/12?g=abc.1.sig&cinema_private=1')).toEqual({ id: 12, g: 'abc.1.sig' });
        expect(L.parseVaultStream('/api/vault/stream/12')).toBeNull();
        expect(L.parseVaultStream('https://x.example/api/downloads/stream/lf_3/video.mp4')).toBeNull();
        expect(L.parseVaultStream(undefined)).toBeNull();
    });
    it('resumes only from a real position and computes watch status', () => {
        expect(L.shouldResume(61000, 120000)).toBe(true);
        expect(L.shouldResume(10000, 120000)).toBe(false);
        expect(L.shouldResume(118000, 120000)).toBe(false);
        expect(L.shouldResume(null, 120000)).toBe(false);
        expect(L.fileStatus({ watched: true, positionMs: 0, durationMs: 100000 })).toBe('watched');
        expect(L.fileStatus({ watched: false, positionMs: 45000, durationMs: 100000 })).toBe('in_progress');
        expect(L.fileStatus({ watched: false, positionMs: 5000, durationMs: 100000 })).toBe('unwatched');
        expect(L.progressPercent({ positionMs: 50000, durationMs: 100000 })).toBe(50);
    });
    it('shuffles and filters playback queues by device capability', () => {
        const list = [
            { id: 1, webPlayable: true },
            { id: 2, webPlayable: false },
            { id: 3, webPlayable: true },
            { id: 4, webPlayable: true },
        ];
        expect(L.buildQueueItems(list, { desktop: false }).map((x) => x.id)).toEqual([1, 3, 4]);
        expect(L.buildQueueItems(list, { desktop: true }).map((x) => x.id)).toEqual([1, 2, 3, 4]);
        const shuffled = L.shuffleList(list, 3, () => 0);
        expect(shuffled[0].id).toBe(3);
        expect(shuffled.map((x) => x.id).sort()).toEqual([1, 2, 3, 4]);
    });
    it('builds browse query params and counts active filters', () => {
        expect(L.countActiveFilters(L.DEFAULT_PREFS)).toBe(0);
        const custom = { ...L.DEFAULT_PREFS, recursive: true, status: 'unwatched', ext: 'mp4', sort: 'name', dir: 'asc' };
        expect(L.countActiveFilters(custom)).toBe(2);
        const qs = L.buildBrowseParams('Trips', 'beach', custom, 200).toString();
        expect(qs).toContain('folder=Trips');
        expect(qs).toContain('recursive=1');
        expect(qs).toContain('status=unwatched');
        expect(qs).toContain('ext=mp4');
    });
    it('keeps queue and prefs strictly in memory and wipes them on lock', () => {
        V.setToken('tok.sig');
        V.updatePrefs({ view: 'list', autoNext: false });
        V.setQueue({ items: [{ id: 10 }, { id: 20 }, { id: 30 }], index: 1, shuffle: false });
        expect(V.getQueue().index).toBe(1);
        V.reshuffleQueue(20);
        expect(V.getQueue().items[0].id).toBe(20);
        expect(V.getQueue().shuffle).toBe(true);
        V.setToken(null);
        expect(V.getQueue().items).toEqual([]);
        expect(V.getPrefs().view).toBe('grid');
        expect(V.getPrefs().autoNext).toBe(true);
    });
    it('number pad input', () => {
        expect(L.padInput('12', '3')).toBe('123');
        expect(L.padInput('123', 'back')).toBe('12');
        expect(L.padInput('123', 'clear')).toBe('');
        expect(L.padInput('1', 'x')).toBe('1');
    });
    it('passcode messages', () => {
        expect(L.passcodeError({ message: 'bad_passcode', data: { remaining: 1 } })).toMatch(/1 try left/);
        expect(L.passcodeError({ message: 'locked', data: { retryAfterSec: 900 } })).toMatch(/15 min/);
    });
    it('plays non-web formats only in the Mac app', () => {
        expect(L.canPlayHere({ webPlayable: false, desktop: false })).toBe(false);
        expect(L.canPlayHere({ webPlayable: false, desktop: true })).toBe(true);
        expect(L.canPlayHere({ webPlayable: true, desktop: false })).toBe(true);
    });
});

describe('private playback', () => {
    it('is flagged by cinema_private=1 in the stream URL', () => {
        expect(isPrivatePlayback({ streamUrl: 'https://x.example/api/vault/stream/1?g=a&cinema_private=1' })).toBe(true);
        expect(isPrivatePlayback({ stream: { url: '/api/vault/stream/1?cinema_private=1' } })).toBe(true);
        expect(isPrivatePlayback({ streamUrl: 'https://x.example/api/downloads/stream/lf_1/video.mp4' })).toBe(false);
        expect(isPrivatePlayback({})).toBe(false);
    });
});

describe('vault slots', () => {
    it('exports only known slots, including the Server library tile', () => {
        for (const key of Object.keys(vault)) expect(host.SLOTS).toContain(key);
        expect(host.slot('serverLibraryTiles', { vault }, ['vault']).map((t) => t.id)).toEqual(['vault']);
        expect(host.slot('routes', { vault }, ['vault']).map((r) => r.path)).toEqual(['/vault']);
    });
});
