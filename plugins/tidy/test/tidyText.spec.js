/* global it, expect, describe */
const { reasonText, errorText, below, unitSummary } = require('../ui/tidyText');

describe('tidy texts', () => {
    it('sums up a folder', () => {
        const moves = ['video', 'copy', 'extra', 'junk', 'junk'].map((kind) => ({ kind }));
        expect(unitSummary({ moves, left: ['x'] })).toBe('2 videos · 1 extra · 2 junk files to clear · 1 unknown file left in place');
    });
    it('explains codes and shortens paths', () => {
        expect(reasonText('in_transmission')).toMatch(/Transmission/);
        expect(errorText('HTTP 500')).toBe('HTTP 500');
        expect(below('/TV', '/TV/Lost/a.mkv')).toBe('Lost/a.mkv');
        expect(below('/TV', '/TV2/a.mkv')).toBe('/TV2/a.mkv');
    });
});
