// Copyright (C) 2017-2026 HomeBot Cinema
/* global describe, it, expect, jest, beforeEach, afterEach */

const ui = require('../ui');
const { SLOTS } = require('../../../src/plugins/host');
const {
    isIpadApp,
    isCoarsePointer,
    normalizeTouchPref,
    resolveTouchMode,
    prefKey,
    ipadPlaybackFeatures,
} = require('../ui/detect');
const { onLongPress } = require('../ui/longPress');
const { formatMs, formatDeltaMs, tapZone, computeScrub, accumulateSeek } = require('../ui/gestureMath');

describe('touch plugin: detection and prefs', () => {
    it('exports only known plugin slots', () => {
        Object.keys(ui).forEach((k) => expect(SLOTS).toContain(k));
    });

    it('detects the iPad native app strictly via window.cinemaNative.platform', () => {
        expect(isIpadApp({})).toBe(false);
        expect(isIpadApp({ cinemaNative: { platform: 'macos' } })).toBe(false);
        expect(isIpadApp({ cinemaNative: { platform: 'ipados' } })).toBe(true);
    });

    it('detects coarse pointers cleanly', () => {
        expect(isCoarsePointer({})).toBe(false);
        expect(isCoarsePointer({ matchMedia: () => ({ matches: false }) })).toBe(false);
        expect(isCoarsePointer({ matchMedia: () => ({ matches: true }) })).toBe(true);
    });

    it('resolves auto/on/off without enabling touch on desktop browsers', () => {
        const desktop = { matchMedia: () => ({ matches: false }) };
        const ipad = { cinemaNative: { platform: 'ipados' }, matchMedia: () => ({ matches: true }) };
        expect(resolveTouchMode('auto', desktop)).toBe(false);
        expect(resolveTouchMode('on', desktop)).toBe(true);
        expect(resolveTouchMode('off', ipad)).toBe(false);
        expect(resolveTouchMode('auto', ipad)).toBe(true);
        expect(normalizeTouchPref('bogus')).toBe('auto');
        expect(prefKey({ ssoScope: 'p1' })).toBe('cinema.touchMode.v1:p1');
    });
});

describe('touch plugin: onLongPress', () => {
    function makeEl() {
        const listeners = {};
        return {
            addEventListener: (n, fn) => { listeners[n] = fn; },
            removeEventListener: (n) => { delete listeners[n]; },
            emit: (n, e) => listeners[n] && listeners[n](e),
        };
    }

    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it('fires callback after 500 ms for a steady touch press', () => {
        const el = makeEl();
        const cb = jest.fn();
        onLongPress(el, cb);
        el.emit('pointerdown', { pointerType: 'touch', clientX: 100, clientY: 100 });
        jest.advanceTimersByTime(499);
        expect(cb).not.toHaveBeenCalled();
        jest.advanceTimersByTime(1);
        expect(cb).toHaveBeenCalledTimes(1);
    });

    it('cancels on mouse presses, finger movement > slop, or pointerup', () => {
        const el = makeEl();
        const cb = jest.fn();
        onLongPress(el, cb);

        el.emit('pointerdown', { pointerType: 'mouse', clientX: 50, clientY: 50 });
        jest.advanceTimersByTime(600);
        expect(cb).not.toHaveBeenCalled();

        el.emit('pointerdown', { pointerType: 'touch', clientX: 50, clientY: 50 });
        el.emit('pointermove', { clientX: 65, clientY: 50 });
        jest.advanceTimersByTime(600);
        expect(cb).not.toHaveBeenCalled();

        el.emit('pointerdown', { pointerType: 'touch', clientX: 50, clientY: 50 });
        el.emit('pointerup', {});
        jest.advanceTimersByTime(600);
        expect(cb).not.toHaveBeenCalled();
    });
});

describe('touch plugin: iPadOS PiP and AirPlay menu gating', () => {
    it('returns false outside the iPad native app or when flags are disabled', () => {
        expect(ipadPlaybackFeatures({})).toEqual({ pip: false, airplay: false });
        expect(ipadPlaybackFeatures({ cinemaNative: { platform: 'macos', features: { pip: true, airplay: true } } }))
            .toEqual({ pip: false, airplay: false });
        expect(ipadPlaybackFeatures({ cinemaNative: { platform: 'ipados', features: { pip: false, airplay: true } } }))
            .toEqual({ pip: false, airplay: true });
        expect(ipadPlaybackFeatures({ cinemaNative: { platform: 'ipados', features: { pip: true, airplay: true } } }))
            .toEqual({ pip: true, airplay: true });
    });
});

describe('touch plugin: player gesture math', () => {
    it('formats timestamps and signed deltas cleanly', () => {
        expect(formatMs(65000)).toBe('1:05');
        expect(formatMs(3661000)).toBe('1:01:01');
        expect(formatDeltaMs(48000)).toBe('+0:48');
        expect(formatDeltaMs(-12000)).toBe('−0:12');
        expect(formatDeltaMs(400)).toBe('0:00');
    });

    it('classifies left/center/right tap zones', () => {
        expect(tapZone(100, 1000)).toBe('left');
        expect(tapZone(500, 1000)).toBe('center');
        expect(tapZone(900, 1000)).toBe('right');
    });

    it('computes clamped horizontal scrub targets and progress', () => {
        const fwd = computeScrub(60000, 600000, 250, 1000);
        expect(fwd.targetMs).toBe(105000);
        expect(fwd.deltaMs).toBe(45000);
        expect(fwd.progress).toBeCloseTo(105000 / 600000, 4);

        const clamped = computeScrub(10000, 100000, -900, 1000);
        expect(clamped.targetMs).toBe(0);
    });

    it('accumulates consecutive double-tap seeks on the same side', () => {
        const first = accumulateSeek(null, 'right', 1000, 30000, 120000);
        expect(first.targetMs).toBe(40000);
        expect(first.label).toBe('+10s');

        const second = accumulateSeek(first, 'right', 1300, 30000, 120000);
        expect(second.targetMs).toBe(50000);
        expect(second.label).toBe('+20s');

        const back = accumulateSeek(second, 'left', 1500, 50000, 120000);
        expect(back.targetMs).toBe(40000);
        expect(back.label).toBe('−10s');

        const reset = accumulateSeek(first, 'right', 2000, 60000, 120000);
        expect(reset.targetMs).toBe(70000);
        expect(reset.label).toBe('+10s');
    });
});
