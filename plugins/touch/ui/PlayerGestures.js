// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "touch": native tablet-style player gesture layer (slot playerOverlays).
// Active only when :root[data-touch='true'] and no player menu/drawer is open.

const React = require('react');
const PropTypes = require('prop-types');
const { isIpadApp } = require('./detect');
const {
    DOUBLE_TAP_MS,
    LONG_PRESS_MS,
    TAP_MAX_MOVE,
    PAN_THRESHOLD,
    SWIPE_DOWN_MIN,
    HOLD_SPEED,
    clamp01,
    formatMs,
    formatDeltaMs,
    tapZone,
    computeScrub,
    accumulateSeek,
} = require('./gestureMath');
const styles = require('./PlayerGestures.less');

function sendShell(method, ...args) {
    try {
        const msg = JSON.stringify({ id: 0, type: 6, args: [method, ...args] });
        if (window.chrome && window.chrome.webview && typeof window.chrome.webview.postMessage === 'function') {
            window.chrome.webview.postMessage(msg);
        } else if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.shell) {
            window.webkit.messageHandlers.shell.postMessage(msg);
        }
    } catch (_) {
        // ignore outside native shell
    }
}

function isTouchActive() {
    return typeof document !== 'undefined' && document.documentElement && document.documentElement.dataset.touch === 'true';
}

const SunIcon = () => (
    <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="12" cy="12" r="4" />
        <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
    </svg>
);

const VolumeIcon = ({ level }) => (
    <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" fill="currentColor" stroke="none" />
        {level > 0.02 ? <path d="M15.54 8.46a5 5 0 0 1 0 7.07" /> : null}
        {level > 0.5 ? <path d="M19.07 4.93a10 10 0 0 1 0 14.14" /> : null}
        {level <= 0.02 ? <path d="M22 9l-6 6M16 9l6 6" /> : null}
    </svg>
);

VolumeIcon.propTypes = { level: PropTypes.number.isRequired };

const PlayerGestures = ({
    timeMs,
    durationMs,
    paused,
    live,
    menusOpen,
    seekTo,
    playbackSpeed,
    setPlaybackSpeed,
    toggleControls,
    togglePlay,
}) => {
    const [hud, setHud] = React.useState(null);
    const [touchOn, setTouchOn] = React.useState(isTouchActive);

    const hudTimerRef = React.useRef(null);
    const tapTimerRef = React.useRef(null);
    const holdTimerRef = React.useRef(null);
    const seekResetTimerRef = React.useRef(null);
    const scrubFlagTimerRef = React.useRef(null);
    const lastTapRef = React.useRef({ at: 0, x: 0, zone: null });
    const seekAccumRef = React.useRef(null);
    const holdSpeedRef = React.useRef({ active: false, prevSpeed: 1 });
    const pointersRef = React.useRef(new Map());
    const twoFingerTapRef = React.useRef(null);
    const gestureRef = React.useRef(null);
    const pinchRef = React.useRef(null);
    const levelRef = React.useRef({ volume: 0.7, brightness: 0.7 });

    React.useEffect(() => {
        setTouchOn(isTouchActive());
        if (typeof MutationObserver !== 'function' || !document.documentElement) return undefined;
        const obs = new MutationObserver(() => setTouchOn(isTouchActive()));
        obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-touch'] });
        return () => obs.disconnect();
    }, []);

    const clearHoldTimer = React.useCallback(() => {
        if (holdTimerRef.current) {
            clearTimeout(holdTimerRef.current);
            holdTimerRef.current = null;
        }
    }, []);

    const applySpeed = React.useCallback((speed) => {
        if (typeof setPlaybackSpeed === 'function') {
            setPlaybackSpeed(speed);
        } else {
            sendShell('mpv-set-prop', ['speed', speed]);
        }
    }, [setPlaybackSpeed]);

    const endSpeedHold = React.useCallback(() => {
        clearHoldTimer();
        if (!holdSpeedRef.current.active) return;
        const restore = holdSpeedRef.current.prevSpeed || 1;
        holdSpeedRef.current.active = false;
        applySpeed(restore);
        setHud(null);
    }, [applySpeed, clearHoldTimer]);

    const setScrubbingFlag = React.useCallback((active, lingerMs = 0) => {
        if (typeof document === 'undefined' || !document.documentElement) return;
        if (scrubFlagTimerRef.current) {
            clearTimeout(scrubFlagTimerRef.current);
            scrubFlagTimerRef.current = null;
        }
        if (active) {
            document.documentElement.dataset.scrubbing = 'true';
        } else if (lingerMs > 0) {
            scrubFlagTimerRef.current = setTimeout(() => {
                scrubFlagTimerRef.current = null;
                if (document.documentElement) delete document.documentElement.dataset.scrubbing;
            }, lingerMs);
        } else {
            delete document.documentElement.dataset.scrubbing;
        }
    }, []);

    React.useEffect(() => () => {
        if (hudTimerRef.current) clearTimeout(hudTimerRef.current);
        if (tapTimerRef.current) clearTimeout(tapTimerRef.current);
        if (seekResetTimerRef.current) clearTimeout(seekResetTimerRef.current);
        setScrubbingFlag(false);
        endSpeedHold();
    }, [endSpeedHold, setScrubbingFlag]);

    const showHud = React.useCallback((next, autoHideMs = 0) => {
        if (hudTimerRef.current) {
            clearTimeout(hudTimerRef.current);
            hudTimerRef.current = null;
        }
        setHud(next);
        if (autoHideMs > 0) {
            hudTimerRef.current = setTimeout(() => setHud(null), autoHideMs);
        }
    }, []);

    const invokeToggleControls = React.useCallback(() => {
        if (typeof toggleControls === 'function') {
            toggleControls();
            return;
        }
        // Fallback if Player.js prop is unavailable
        const playerRoot = document.querySelector('[class*="player-container"]');
        if (playerRoot) {
            playerRoot.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, view: window }));
        }
    }, [toggleControls]);

    if (!touchOn || menusOpen) return null;

    const onPointerDown = (e) => {
        if (e.pointerType !== 'touch') return;
        e.currentTarget.setPointerCapture(e.pointerId);
        pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

        if (pointersRef.current.size === 2) {
            clearHoldTimer();
            endSpeedHold();
            if (tapTimerRef.current) { clearTimeout(tapTimerRef.current); tapTimerRef.current = null; }
            const pts = Array.from(pointersRef.current.values());
            const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
            pinchRef.current = { startDist: dist, applied: null };
            const startPts = new Map();
            pointersRef.current.forEach((p, id) => startPts.set(id, { x: p.x, y: p.y }));
            twoFingerTapRef.current = { startedAt: Date.now(), startPts, moved: false, fired: false };
            gestureRef.current = null;
            return;
        }

        if (pointersRef.current.size === 1) {
            const rect = e.currentTarget.getBoundingClientRect();
            gestureRef.current = {
                id: e.pointerId,
                x0: e.clientX,
                y0: e.clientY,
                width: rect.width || window.innerWidth,
                height: rect.height || window.innerHeight,
                mode: null,
                startTimeMs: Number.isFinite(timeMs) ? timeMs : 0,
                startVol: levelRef.current.volume,
                startBri: levelRef.current.brightness,
                targetMs: null,
                lastSeekAt: 0,
                x: e.clientX,
                y: e.clientY,
            };

            clearHoldTimer();
            holdTimerRef.current = setTimeout(() => {
                holdTimerRef.current = null;
                const g = gestureRef.current;
                if (!g || g.mode || g.id !== e.pointerId) return;
                if (tapTimerRef.current) { clearTimeout(tapTimerRef.current); tapTimerRef.current = null; }
                g.mode = 'speedHold';
                const prev = Number.isFinite(playbackSpeed) && playbackSpeed > 0 ? playbackSpeed : 1;
                holdSpeedRef.current = { active: true, prevSpeed: prev };
                applySpeed(HOLD_SPEED);
                showHud({ kind: 'speed', label: '2× Speed' });
            }, LONG_PRESS_MS);
        }
    };

    const onPointerMove = (e) => {
        if (e.pointerType !== 'touch' || !pointersRef.current.has(e.pointerId)) return;
        pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

        if (pointersRef.current.size === 2 && pinchRef.current) {
            const two = twoFingerTapRef.current;
            if (two && !two.moved) {
                const start = two.startPts.get(e.pointerId);
                if (start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > TAP_MAX_MOVE) {
                    two.moved = true;
                }
            }
            const pts = Array.from(pointersRef.current.values());
            const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
            if (pinchRef.current.startDist > 20) {
                const ratio = dist / pinchRef.current.startDist;
                if (ratio > 1.25 && pinchRef.current.applied !== 'fill') {
                    pinchRef.current.applied = 'fill';
                    if (two) two.moved = true;
                    sendShell('mpv-set-prop', ['panscan', 1]);
                    showHud({ kind: 'pill', label: 'Fill Screen', side: 'center' }, 750);
                } else if (ratio < 0.78 && pinchRef.current.applied !== 'fit') {
                    pinchRef.current.applied = 'fit';
                    if (two) two.moved = true;
                    sendShell('mpv-set-prop', ['panscan', 0]);
                    showHud({ kind: 'pill', label: 'Fit Screen', side: 'center' }, 750);
                }
            }
            return;
        }

        const g = gestureRef.current;
        if (!g || g.id !== e.pointerId) return;
        g.x = e.clientX;
        g.y = e.clientY;
        const dx = e.clientX - g.x0;
        const dy = e.clientY - g.y0;

        if (g.mode === 'speedHold') return;

        if (!g.mode) {
            if (Math.hypot(dx, dy) < PAN_THRESHOLD) return;
            clearHoldTimer();
            if (tapTimerRef.current) { clearTimeout(tapTimerRef.current); tapTimerRef.current = null; }
            if (Math.abs(dx) > Math.abs(dy) * 1.25) {
                if (live || !Number.isFinite(durationMs) || durationMs <= 0) return;
                g.mode = 'scrub';
                setScrubbingFlag(true);
            } else if (Math.abs(dy) > Math.abs(dx) * 1.25) {
                if (g.y0 < g.height * 0.22 && dy > 0) {
                    g.mode = 'swipeDown';
                } else if (isIpadApp()) {
                    g.mode = g.x0 < g.width / 2 ? 'brightness' : 'volume';
                }
            }
        }

        if (g.mode === 'scrub') {
            const { targetMs, deltaMs, progress } = computeScrub(g.startTimeMs, durationMs, dx, g.width);
            g.targetMs = targetMs;
            const now = Date.now();
            // Live visual scrubbing: update the actual video frame right under your finger (throttled ~8 fps).
            if (typeof seekTo === 'function' && (now - g.lastSeekAt) >= 120) {
                g.lastSeekAt = now;
                seekTo(targetMs);
            }
            showHud({
                kind: 'scrub',
                timeLabel: formatMs(targetMs),
                deltaLabel: formatDeltaMs(deltaMs),
                progress,
            });
        } else if (g.mode === 'brightness') {
            const next = clamp01(g.startBri - dy / (g.height * 0.6));
            levelRef.current.brightness = next;
            sendShell('ipad-brightness', next);
            showHud({ kind: 'gauge', side: 'left', gauge: 'brightness', value: next });
        } else if (g.mode === 'volume') {
            const next = clamp01(g.startVol - dy / (g.height * 0.6));
            levelRef.current.volume = next;
            sendShell('ipad-volume', next);
            showHud({ kind: 'gauge', side: 'right', gauge: 'volume', value: next });
        } else if (g.mode === 'swipeDown' && dy > 36) {
            showHud({
                kind: 'pill',
                label: dy >= SWIPE_DOWN_MIN ? 'Release to close' : 'Pull down to close',
                side: 'center',
            });
        }
    };

    const onPointerUp = (e) => {
        if (e.pointerType !== 'touch') return;
        const two = twoFingerTapRef.current;
        if (two && !two.fired && !two.moved && (Date.now() - two.startedAt) <= 380 && typeof togglePlay === 'function') {
            two.fired = true;
            const willPlay = !!paused;
            togglePlay();
            showHud({ kind: 'pill', label: willPlay ? '▶ Play' : '⏸ Pause', side: 'center' }, 650);
        }
        pointersRef.current.delete(e.pointerId);
        if (pointersRef.current.size < 2) {
            pinchRef.current = null;
        }
        if (pointersRef.current.size === 0) {
            twoFingerTapRef.current = null;
        }
        clearHoldTimer();

        const g = gestureRef.current;
        if (!g || g.id !== e.pointerId) return;
        gestureRef.current = null;

        if (g.mode === 'speedHold') {
            endSpeedHold();
            return;
        }
        if (g.mode === 'scrub') {
            setHud(null);
            setScrubbingFlag(false, 250);
            if (g.targetMs !== null && typeof seekTo === 'function') {
                seekTo(g.targetMs);
            }
            return;
        }
        if (g.mode === 'brightness' || g.mode === 'volume') {
            if (hudTimerRef.current) clearTimeout(hudTimerRef.current);
            hudTimerRef.current = setTimeout(() => setHud(null), 550);
            return;
        }
        if (g.mode === 'swipeDown') {
            setHud(null);
            if (e.clientY - g.y0 >= SWIPE_DOWN_MIN) {
                window.history.back();
            }
            return;
        }

        const dx = e.clientX - g.x0;
        const dy = e.clientY - g.y0;
        if (Math.hypot(dx, dy) > TAP_MAX_MOVE) return;

        const now = Date.now();
        const zone = tapZone(e.clientX, g.width);
        const canSeekNow = !live && Number.isFinite(durationMs) && durationMs > 0 && typeof seekTo === 'function';
        const prev = lastTapRef.current;

        // Rapid follow-up taps continue accumulating ±10s/20s/30s without waiting for another pair.
        const continuingAccum = canSeekNow
            && zone !== 'center'
            && seekAccumRef.current
            && seekAccumRef.current.side === zone
            && (now - seekAccumRef.current.at) <= 650;

        const isDouble = canSeekNow
            && zone !== 'center'
            && (continuingAccum || (now - prev.at <= DOUBLE_TAP_MS && prev.zone === zone && Math.abs(e.clientX - prev.x) < 120));

        if (isDouble) {
            if (tapTimerRef.current) { clearTimeout(tapTimerRef.current); tapTimerRef.current = null; }
            lastTapRef.current = { at: 0, x: 0, zone: null };
            const next = accumulateSeek(seekAccumRef.current, zone, now, timeMs, durationMs);
            seekAccumRef.current = next;
            if (seekResetTimerRef.current) clearTimeout(seekResetTimerRef.current);
            seekResetTimerRef.current = setTimeout(() => { seekAccumRef.current = null; }, 700);
            seekTo(next.targetMs);
            showHud({ kind: 'seekRipple', side: zone, label: next.label }, 700);
            return;
        }

        lastTapRef.current = { at: now, x: e.clientX, zone };
        if (tapTimerRef.current) clearTimeout(tapTimerRef.current);
        tapTimerRef.current = setTimeout(() => {
            tapTimerRef.current = null;
            invokeToggleControls();
        }, zone === 'center' ? 0 : DOUBLE_TAP_MS);
    };

    const onPointerCancel = (e) => {
        pointersRef.current.delete(e.pointerId);
        clearHoldTimer();
        if (pointersRef.current.size === 0) {
            endSpeedHold();
            setScrubbingFlag(false);
            gestureRef.current = null;
            pinchRef.current = null;
            twoFingerTapRef.current = null;
            setHud(null);
        }
    };

    return (
        <div
            className={styles['gesture-layer']}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerCancel}
            aria-hidden="true"
        >
            {hud && hud.kind === 'speed' ? (
                <div className={styles['speed-pill']}>
                    <span>{hud.label}</span>
                    <span className={styles['speed-arrows']}>▶▶</span>
                </div>
            ) : null}

            {hud && hud.kind === 'scrub' ? (
                <div className={styles['scrub-hud']}>
                    <div className={styles['scrub-row']}>
                        <span className={styles['scrub-time']}>{hud.timeLabel}</span>
                        <span className={styles['scrub-delta']}>{hud.deltaLabel}</span>
                    </div>
                    <div className={styles['scrub-track']}>
                        <div className={styles['scrub-fill']} style={{ width: `${Math.round(hud.progress * 100)}%` }} />
                    </div>
                </div>
            ) : null}

            {hud && hud.kind === 'gauge' ? (
                <div className={`${styles['gauge-hud']} ${styles[hud.side] || ''}`}>
                    <div className={styles['gauge-icon']}>
                        {hud.gauge === 'brightness' ? <SunIcon /> : <VolumeIcon level={hud.value} />}
                    </div>
                    <div className={styles['gauge-track']}>
                        <div className={styles['gauge-fill']} style={{ height: `${Math.round(hud.value * 100)}%` }} />
                    </div>
                    <div className={styles['gauge-value']}>{Math.round(hud.value * 100)}%</div>
                </div>
            ) : null}

            {hud && hud.kind === 'seekRipple' ? (
                <div className={`${styles['seek-ripple']} ${styles[hud.side] || ''}`}>
                    <div className={styles['seek-arrows']}>{hud.side === 'left' ? '◀◀' : '▶▶'}</div>
                    <div className={styles['seek-label']}>{hud.label}</div>
                </div>
            ) : null}

            {hud && hud.kind === 'pill' ? (
                <div className={`${styles['hud']} ${styles[hud.side] || ''}`}>
                    {hud.label}
                </div>
            ) : null}
        </div>
    );
};

PlayerGestures.propTypes = {
    timeMs: PropTypes.number,
    durationMs: PropTypes.number,
    paused: PropTypes.bool,
    live: PropTypes.bool,
    menusOpen: PropTypes.bool,
    seekTo: PropTypes.func,
    playbackSpeed: PropTypes.number,
    setPlaybackSpeed: PropTypes.func,
    toggleControls: PropTypes.func,
    togglePlay: PropTypes.func,
};

module.exports = PlayerGestures;
