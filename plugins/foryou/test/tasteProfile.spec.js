// Copyright (C) 2017-2026 HomeBot Cinema
/* global describe, it, expect, jest, beforeEach */

const mockApi = jest.fn();
jest.mock('stremio/common/serverApi', () => ({ api: (...args) => mockApi(...args) }), { virtual: true });

const state = require('../ui/state');

describe('foryou: an open page', () => {
    beforeEach(() => {
        mockApi.mockReset();
        mockApi.mockResolvedValue({ ok: true });
        state.invalidateCache();
    });

    it('updates cards on a like without refetching, and reloads when the taste profile is saved', async () => {
        let data = { rows: [{ id: 'r', items: [{ id: 'tt1', feedback: 0 }, { id: 'tt2', feedback: 0 }] }] };
        const reload = jest.fn();
        const stop = state.follow((update) => { data = update(data); }, reload);

        await state.sendFeedback({ imdbId: 'tt1', type: 'movie', signal: 1 });
        expect(data.rows[0].items[0].feedback).toBe(1);
        expect(reload).not.toHaveBeenCalled();

        await state.saveBase({ lanes: {} });
        expect(mockApi).toHaveBeenLastCalledWith('PUT', '/api/foryou/base', { base: { lanes: {} } });
        expect(reload).toHaveBeenCalledTimes(1);
        stop();
    });

    it('does not cache rows while the server is still indexing', async () => {
        mockApi.mockResolvedValue({ building: true, rows: [] });
        await state.fetchRows({ profileId: 1 });
        await state.fetchRows({ profileId: 1 });
        expect(mockApi).toHaveBeenCalledTimes(2);
    });
});
