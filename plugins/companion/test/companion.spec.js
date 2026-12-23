// Copyright (C) 2017-2026 HomeBot Cinema
/* global describe, it, expect */
const { statusLine } = require('../ui/logic');

describe('companion plugin: Home panel status line', () => {
    const scenes = [{ id: 'red', name: 'Red' }];

    it('says what play and pause will do', () => {
        expect(statusLine({ auto: true, hold: null, scenes })).toMatch(/Dims on play/);
        expect(statusLine({ auto: true, hold: 'red', scenes })).toBe('Holding Red until you stop watching');
        expect(statusLine({ auto: false, hold: null, scenes })).toMatch(/leave the lights alone/);
    });
});
