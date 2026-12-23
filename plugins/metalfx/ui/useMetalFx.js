// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "metalfx": Hook managing Apple MetalFX 4K AI Upscaler state, stream analysis, telemetry, and overlay menu.

const { useState, useEffect, useCallback, useMemo } = require('react');
const { analyzeStream } = require('./logic');

let commonModule = null;
try {
    commonModule = require('stremio/common');
} catch (e) {
    void e;
}
const usePlatform = (commonModule && commonModule.usePlatform) || (() => ({ shell: null }));

const SHARPNESS_KEY = 'cinema_upscale_sharpness';

function savedSharpness() {
    try {
        const value = parseFloat(localStorage.getItem(SHARPNESS_KEY));
        return value >= 0 && value <= 1 ? value : null;
    } catch (e) {
        void e;
        return null;
    }
}

// Shared overlay menu state across playerMenuItems and playerOverlays
let s_menuOpen = false;
const s_menuListeners = new Set();
function setMenuOpenGlobal(val) {
    s_menuOpen = typeof val === 'function' ? val(s_menuOpen) : !!val;
    s_menuListeners.forEach((fn) => {
        try {
            fn(s_menuOpen);
        } catch (_) {
            void 0;
        }
    });
}

// On or off, shared too: the control bar button must change when the panel's switch does
let s_active = null;
const s_activeListeners = new Set();
function readActive() {
    if (s_active !== null) return s_active;
    try {
        s_active = localStorage.getItem('cinema_metalfx_enabled') === 'true';
    } catch (e) {
        void e;
        s_active = false;
    }
    return s_active;
}
function setActiveGlobal(val) {
    s_active = !!val;
    s_activeListeners.forEach((fn) => fn(s_active));
}

function useMetalFx(stream) {
    const platform = usePlatform();
    const isNativeMac = useMemo(() => {
        if (typeof window !== 'undefined' && window.cinemaNative && window.cinemaNative.platform === 'ipados') {
            return Boolean(window.cinemaNative.features && window.cinemaNative.features.metalfx === true);
        }
        return !!(
            (typeof window !== 'undefined' && window.__TAURI__) ||
            (typeof window !== 'undefined' && window.chrome?.webview) ||
            (platform && platform.shell && platform.shell.active)
        );
    }, [platform]);

    const [active, setActive] = useState(readActive);
    useEffect(() => {
        s_activeListeners.add(setActive);
        setActive(readActive());
        return () => { s_activeListeners.delete(setActive); };
    }, []);

    const [menuOpen, setMenuOpen] = useState(s_menuOpen);
    useEffect(() => {
        s_menuListeners.add(setMenuOpen);
        return () => { s_menuListeners.delete(setMenuOpen); };
    }, []);

    const toggleMenu = useCallback(() => setMenuOpenGlobal((prev) => !prev), []);
    const closeMenu = useCallback(() => setMenuOpenGlobal(false), []);

    const [telemetry, setTelemetry] = useState({
        inWidth: 1920,
        inHeight: 1080,
        outWidth: 3840,
        outHeight: 2160,
        lastGpuTimeMs: 0.0,
        active: false,
        aiScale: 0,
        // null until a native app that has the control reports it
        sharpness: null,
    });

    const streamAnalysis = useMemo(() => analyzeStream(stream), [stream]);

    // Synchronize initial state to native layer on mount
    useEffect(() => {
        if (!isNativeMac) return;
        if (platform?.shell?.send) {
            platform.shell.send('metalfx-set-upscale', active);
            const sharpness = savedSharpness();
            if (sharpness !== null) platform.shell.send('metalfx-set-sharpness', sharpness);
            platform.shell.send('metalfx-get-status');
        }
    }, [isNativeMac, active, platform]);

    // Poll live telemetry while menu is open or active
    useEffect(() => {
        if (!isNativeMac || !platform?.shell?.send) return;
        platform.shell.send('metalfx-get-status');
        if (menuOpen) {
            const interval = setInterval(() => {
                platform.shell.send('metalfx-get-status');
            }, 1000);
            return () => clearInterval(interval);
        }
    }, [isNativeMac, platform, menuOpen, active]);

    // Listen for state and telemetry events from native shell
    useEffect(() => {
        if (!platform?.shell?.on) return;
        const onGpuChanged = (data) => {
            if (data && typeof data.enabled === 'boolean') {
                setActiveGlobal(data.enabled);
            }
        };
        const onStatusChanged = (status) => {
            if (status) {
                setTelemetry({
                    inWidth: status.in_width || 1920,
                    inHeight: status.in_height || 1080,
                    outWidth: status.out_width || 3840,
                    outHeight: status.out_height || 2160,
                    lastGpuTimeMs: status.last_gpu_time_ms || 0.0,
                    active: !!status.metalfx_active,
                    aiScale: status.ai_scale || 0,
                    sharpness: typeof status.sharpness === 'number' ? status.sharpness : null,
                });
            }
        };

        platform.shell.on('gpu-video-processing-changed', onGpuChanged);
        platform.shell.on('metalfx-status-changed', onStatusChanged);

        return () => {
            if (platform?.shell?.off) {
                platform.shell.off('gpu-video-processing-changed', onGpuChanged);
                platform.shell.off('metalfx-status-changed', onStatusChanged);
            }
        };
    }, [platform]);

    const toggle = useCallback((forced) => {
        const next = typeof forced === 'boolean' ? forced : !active;
        setActiveGlobal(next);
        try {
            localStorage.setItem('cinema_metalfx_enabled', next ? 'true' : 'false');
        } catch (e) {
            void e;
        }

        if (typeof window !== 'undefined' && window.__TAURI__?.invoke) {
            window.__TAURI__.invoke('metalfx_toggle', { enable: next }).catch((e) => {
                void e;
            });
        }

        if (platform?.shell?.send) {
            platform.shell.send('metalfx-set-upscale', next);
            platform.shell.send('mpv-set-gpu-video-processing', next);
            platform.shell.send('metalfx-get-status');
        } else if (typeof window !== 'undefined' && window.chrome?.webview?.postMessage) {
            try {
                window.chrome.webview.postMessage(JSON.stringify({
                    id: 0,
                    type: 6,
                    args: ['metalfx-set-upscale', next],
                }));
            } catch (e) {
                void e;
            }
        }
    }, [active, platform]);

    const setSharpness = useCallback((value) => {
        try {
            localStorage.setItem(SHARPNESS_KEY, String(value));
        } catch (e) {
            void e;
        }
        setTelemetry((prev) => ({ ...prev, sharpness: value }));
        platform?.shell?.send?.('metalfx-set-sharpness', value);
    }, [platform]);

    return {
        isNativeMac,
        setSharpness,
        active,
        toggle,
        streamAnalysis,
        telemetry,
        menuOpen,
        toggleMenu,
        closeMenu,
    };
}

module.exports = { useMetalFx, analyzeStream };
