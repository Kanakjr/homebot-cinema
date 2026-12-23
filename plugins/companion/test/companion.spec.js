// Copyright (C) 2017-2026 HomeBot Cinema
/* global describe, it, expect */
const { statusLine } = require('../ui/logic');

describe('companion plugin: Home panel status line', () => {
    const scenes = [{ id: 'red', name: 'Red' }];

    it('says what play and pause will do', () => {
        expect(statusLine({ auto: true, hold: null, scenes })).toMatch(/Dims on play/);
        expect(statusLine({ auto: true, hold: 'red', scenes })).toBe('Holding Red until you stop watching');
        expect(statusLine({ auto: true, hold: 'level', scenes })).toBe('Holding your brightness until you stop watching');
        expect(statusLine({ auto: false, hold: null, scenes })).toMatch(/leave the lights alone/);
    });
});

// A missing rule is silent: CSS modules just give undefined and the control renders as bare text.
describe('companion plugin: Home panel styles', () => {
    it('defines every class the panel uses', () => {
        const fs = require('fs');
        const path = require('path');
        const read = (file) => fs.readFileSync(path.join(__dirname, '../ui', file), 'utf8');
        const used = new Set([...read('HomeControl.js').matchAll(/styles\['([^']+)'\]/g)].map((m) => m[1]));
        const less = read('HomeControl.less');
        expect([...used].filter((cls) => !new RegExp(`\\.${cls}(?![\\w-])`).test(less))).toEqual([]);
    });
});
