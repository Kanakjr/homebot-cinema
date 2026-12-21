// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "touch": pure touch-mode detection and preference helpers (tested by test/touch.spec.js).

const PREF_VALUES = ['auto', 'on', 'off'];
const EVENT_NAME = 'cinema-touch-mode-changed';

function prefKey(win = typeof window !== 'undefined' ? window : null) {
    const scope = (win && win.ssoScope) ? String(win.ssoScope) : '';
    return scope ? `cinema.touchMode.v1:${scope}` : 'cinema.touchMode.v1';
}

function isIpadApp(win = typeof window !== 'undefined' ? window : null) {
    return Boolean(win && win.cinemaNative && win.cinemaNative.platform === 'ipados');
}

function isCoarsePointer(win = typeof window !== 'undefined' ? window : null) {
    return Boolean(win && typeof win.matchMedia === 'function' && win.matchMedia('(pointer: coarse)').matches);
}

function normalizeTouchPref(raw) {
    return PREF_VALUES.includes(raw) ? raw : 'auto';
}

function resolveTouchMode(pref = 'auto', win = typeof window !== 'undefined' ? window : null) {
    const mode = normalizeTouchPref(pref);
    if (mode === 'on') return true;
    if (mode === 'off') return false;
    return isIpadApp(win) || isCoarsePointer(win);
}

function loadTouchPref(win = typeof window !== 'undefined' ? window : null) {
    if (!win || !win.localStorage) return 'auto';
    try {
        return normalizeTouchPref(win.localStorage.getItem(prefKey(win)));
    } catch (_) {
        return 'auto';
    }
}

function saveTouchPref(pref, win = typeof window !== 'undefined' ? window : null) {
    const next = normalizeTouchPref(pref);
    if (!win || !win.localStorage) return next;
    try {
        win.localStorage.setItem(prefKey(win), next);
    } catch (_) {
        // storage unavailable
    }
    if (typeof win.dispatchEvent === 'function' && typeof win.CustomEvent === 'function') {
        win.dispatchEvent(new win.CustomEvent(EVENT_NAME, { detail: { pref: next } }));
    }
    return next;
}

function ipadPlaybackFeatures(win = typeof window !== 'undefined' ? window : null) {
    if (!isIpadApp(win)) return { pip: false, airplay: false };
    const features = (win && win.cinemaNative && win.cinemaNative.features) || {};
    return {
        pip: features.pip === true,
        airplay: features.airplay === true,
    };
}

module.exports = {
    PREF_VALUES,
    EVENT_NAME,
    prefKey,
    isIpadApp,
    isCoarsePointer,
    normalizeTouchPref,
    resolveTouchMode,
    loadTouchPref,
    saveTouchPref,
    ipadPlaybackFeatures,
};
