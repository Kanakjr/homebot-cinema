/* global describe, it, expect */
// Copyright (C) 2017-2026 HomeBot Cinema
const ui = require('../ui');

describe('torrents plugin UI registration', () => {
    it('exports expected slots', () => {
        expect(Array.isArray(ui.routes)).toBe(true);
        expect(ui.routes[0].path).toBe('/torrents');
        expect(ui.sidebarTabs[0].id).toBe('torrents');
        expect(ui.discoverActions[0].id).toBe('torrents-link');
        expect(ui.metaDetailsSections[0].id).toBe('torrents-releases');
        expect(ui.adminTabs[0].id).toBe('torrents');
    });
});
