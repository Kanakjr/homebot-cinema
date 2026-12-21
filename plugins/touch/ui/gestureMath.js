// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "touch": pure gesture math & formatting helpers (unit-tested in test/touch.spec.js).

const SEEK_STEP_MS = 10000;
const DOUBLE_TAP_MS = 300;
const LONG_PRESS_MS = 400;
const TAP_MAX_MOVE = 12;
const PAN_THRESHOLD = 18;
const SWIPE_DOWN_MIN = 110;
const HOLD_SPEED = 2;

function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
}

function clamp01(v) {
    return clamp(v, 0, 1);
}

function formatMs(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '0:00';
    const total = Math.floor(ms / 1000);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = String(total % 60).padStart(2, '0');
    return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

function formatDeltaMs(deltaMs) {
    if (!Number.isFinite(deltaMs) || Math.abs(deltaMs) < 1000) return '0:00';
    const sign = deltaMs > 0 ? '+' : '−';
    return `${sign}${formatMs(Math.abs(deltaMs))}`;
}

/** Classifies a single-tap zone: 'left' | 'center' | 'right'. */
function tapZone(x, width) {
    if (!Number.isFinite(width) || width <= 0) return 'center';
    if (x < width * 0.36) return 'left';
    if (x > width * 0.64) return 'right';
    return 'center';
}

/** Computes scrub target and delta given horizontal finger travel across the player width. */
function computeScrub(startTimeMs, durationMs, dx, width) {
    const safeDur = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0;
    const safeWidth = Number.isFinite(width) && width > 0 ? width : 1;
    const spanMs = Math.min(safeDur, 180000);
    const rawDelta = (dx / safeWidth) * spanMs;
    const targetMs = clamp((Number.isFinite(startTimeMs) ? startTimeMs : 0) + rawDelta, 0, safeDur);
    const deltaMs = targetMs - (Number.isFinite(startTimeMs) ? startTimeMs : 0);
    const progress = safeDur > 0 ? clamp01(targetMs / safeDur) : 0;
    return { targetMs, deltaMs, progress };
}

/** Next cumulative double-tap seek state for rapid taps on left or right side. */
function accumulateSeek(prev, side, nowMs, baseTimeMs, durationMs, stepMs = SEEK_STEP_MS) {
    const safeDur = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0;
    const continuing = prev && prev.side === side && (nowMs - prev.at) <= 650;
    const deltaMs = (continuing ? prev.deltaMs : 0) + (side === 'right' ? stepMs : -stepMs);
    const originMs = continuing ? prev.originMs : (Number.isFinite(baseTimeMs) ? baseTimeMs : 0);
    const targetMs = clamp(originMs + deltaMs, 0, safeDur);
    const appliedDeltaMs = targetMs - originMs;
    const secs = Math.round(Math.abs(appliedDeltaMs) / 1000);
    const label = side === 'right' ? `+${secs}s` : `−${secs}s`;
    return {
        side,
        at: nowMs,
        originMs,
        deltaMs: appliedDeltaMs,
        targetMs,
        label,
    };
}

module.exports = {
    SEEK_STEP_MS,
    DOUBLE_TAP_MS,
    LONG_PRESS_MS,
    TAP_MAX_MOVE,
    PAN_THRESHOLD,
    SWIPE_DOWN_MIN,
    HOLD_SPEED,
    clamp,
    clamp01,
    formatMs,
    formatDeltaMs,
    tapZone,
    computeScrub,
    accumulateSeek,
};
