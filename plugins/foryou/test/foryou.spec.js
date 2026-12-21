// Copyright (C) 2017-2026 HomeBot Cinema
/* global describe, it, expect, jest, beforeEach */

const mockApi = jest.fn();
jest.mock('stremio/common/serverApi', () => ({ api: (...args) => mockApi(...args) }), { virtual: true });

const plugin = require('../ui');
const state = require('../ui/state');
const { SLOTS } = require('../../../src/plugins/host');

describe('foryou UI plugin', () => {
    beforeEach(() => {
        mockApi.mockReset();
        state.invalidateCache();
    });

    it('exports only known plugin slots', () => {
        Object.keys(plugin).forEach((k) => expect(SLOTS).toContain(k));
        expect(plugin.boardRows[0].id).toBe('foryou-board');
        expect(plugin.sidebarTabs[0]).toMatchObject({ id: 'foryou', href: '/foryou', after: 'discover' });
        expect(plugin.routes[0].path).toBe('/foryou');
        expect(plugin.metaDetailsSections[0].id).toBe('foryou-feedback');
    });

    it('caches rows per profile/filter and invalidates on feedback or refresh', async () => {
        mockApi.mockResolvedValue({ rows: [{ id: 'top-picks', items: [{ id: 'tt1' }] }] });
        await state.fetchRows({ profileId: 1, scope: 'board', excludeIds: ['tt9'] });
        await state.fetchRows({ profileId: 1, scope: 'board', excludeIds: ['tt9'] });
        expect(mockApi).toHaveBeenCalledTimes(1);
        expect(mockApi).toHaveBeenCalledWith('GET', '/api/foryou/rows?scope=board&exclude=tt9');

        await state.fetchRows({ profileId: 2, scope: 'board', excludeIds: ['tt9'] });
        expect(mockApi).toHaveBeenCalledTimes(2);

        const events = [];
        const unsub = state.subscribe((e) => events.push(e));
        mockApi.mockResolvedValue({ ok: true });
        await state.sendFeedback({ imdbId: 'tt1', type: 'movie', signal: -1 });
        expect(events[0]).toEqual({ kind: 'feedback', imdbId: 'tt1', type: 'movie', signal: -1 });

        mockApi.mockResolvedValue({ rows: [] });
        await state.fetchRows({ profileId: 1, scope: 'board', excludeIds: ['tt9'] });
        expect(mockApi).toHaveBeenCalledTimes(4);
        unsub();
    });

    it('optimistically updates likes and hides dismissed titles across rows', () => {
        const rows = [
            { id: 'r1', items: [{ id: 'tt1', feedback: 0 }, { id: 'tt2', feedback: 0 }] },
            { id: 'r2', items: [{ id: 'tt1', feedback: 0 }] },
        ];
        const liked = state.applyOptimisticFeedback(rows, 'tt1', 1);
        expect(liked[0].items[0].feedback).toBe(1);
        expect(liked[1].items[0].feedback).toBe(1);

        const dismissed = state.applyOptimisticFeedback(rows, 'tt1', -1);
        expect(dismissed.length).toBe(1);
        expect(dismissed[0].items.map((i) => i.id)).toEqual(['tt2']);
    });
});
