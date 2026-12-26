/* global describe, it, expect */
// Copyright (C) 2017-2026 HomeBot Cinema
const ui = require('../ui');
const helpers = require('../ui/helpers');

describe('torrents plugin UI registration', () => {
    it('exports expected slots including Home board row and valid addons icon', () => {
        expect(ui.routes[0].path).toBe('/torrents');
        expect(ui.sidebarTabs[0].id).toBe('torrents');
        expect(ui.sidebarTabs[0].icon).toBe('addons');
        expect(ui.boardRows[0].id).toBe('torrents-trending-row');
        expect(ui.discoverActions[0].id).toBe('torrents-link');
        expect(ui.metaDetailsSections[0].id).toBe('torrents-releases');
        expect(ui.adminTabs[0].id).toBe('torrents');
    });
});

describe('torrents UI helpers', () => {
    it('formats ISO and chart upload dates with year on older years and age', () => {
        const now = Date.parse('2026-12-27T00:00:00Z');
        expect(helpers.formatUploadDate('2026-12-25T00:00:00Z', now)).toBe('Dec 25 (2d ago)');
        expect(helpers.formatUploadDate('2026-06-26T12:23:00Z', now)).toBe('Jun 26 (183d ago)');
        expect(helpers.formatUploadDate('2025-11-01T00:00:00Z', now)).toBe('Nov 1, 2025 (1y ago)');
        expect(helpers.formatUploadDate('2025-04-08T02:27:40Z', now)).toBe('Apr 8, 2025 (1y ago)');
        expect(helpers.formatUploadDate('2022-04-09T08:50:12Z', now)).toBe('Apr 9, 2022 (4y ago)');
        expect(helpers.formatUploadDate('8pm Dec. 23rd', now)).toBe('Dec 23 (4d ago)');
        expect(helpers.formatUploadDate('Nov. 28th \'26', now)).toBe('Nov 28 (29d ago)');
        expect(helpers.formatUploadDate('Dec. 30th', now)).toBe('Dec 30, 2025 (362d ago)');
    });

    it('groups releases by tier cleanly', () => {
        const tiers = helpers.groupReleasesByTier([
            { title: 'Pack', parsed: { isPack: true } },
            { title: '4K', parsed: { resolution: '4K' } },
            { title: 'CAM', parsed: { resolution: '1080p', isCam: true } },
            { title: 'HD', parsed: { resolution: '1080p' } },
        ]);
        expect(tiers.map((t) => t.id)).toEqual(['packs', '4k', '1080p', 'cam']);
    });

    it('filters chart cards by CAM, resolution, packs, and language', () => {
        const items = [
            { key: '1', hasPack: false, resolutions: ['1080p'], languages: [], releases: [{ parsed: { isCam: true } }] },
            { key: '2', hasPack: true, resolutions: ['4K'], languages: ['Hindi'], releases: [{ parsed: { isCam: false } }] },
        ];
        expect(helpers.filterChartItems(items, { hideCam: true }).map((x) => x.key)).toEqual(['2']);
        expect(helpers.filterChartItems(items, { packsOnly: true }).map((x) => x.key)).toEqual(['2']);
        expect(helpers.filterChartItems(items, { resolution: '4K' }).map((x) => x.key)).toEqual(['2']);
        expect(helpers.filterChartItems(items, { language: 'Hindi' }).map((x) => x.key)).toEqual(['2']);
        expect(helpers.extractLanguages(items)).toEqual(['Hindi']);
    });

    it('picks best match release over higher-seeded CAM', () => {
        const best = helpers.pickBestRelease([
            { title: 'Cam', seeders: 999, parsed: { isCam: true } },
            { title: 'Clean', seeders: 50, parsed: { isCam: false }, qualityMatch: { best: true } },
        ]);
        expect(best.title).toBe('Clean');
    });
});
