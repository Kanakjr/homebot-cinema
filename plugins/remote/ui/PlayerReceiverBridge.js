// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "remote": Player bridge mounted in playerOverlays.
// Exposes direct player control (seek, playNext) to the ReceiverBridge and
// reports high-precision playback progress to the server so remotes stay in sync.

const React = require('react');
const PropTypes = require('prop-types');
const { api } = require('stremio/common/serverApi');
const pm = require('stremio/common/profileManager');
const { isPrivatePlayback } = require('stremio/common/privatePlayback');
const {
    getState,
    registerPlayerBridge,
    takeStartOver,
    unregisterPlayerBridge,
} = require('./remoteState');

const REPORT_INTERVAL_MS = 5000;
const JUMP_MS = 3000; // a step this big between two updates is a seek
const STALL_MS = 2500; // playing, but the clock stood still this long: it is loading

const isStalled = (paused, movedAt, now) => !paused && now - movedAt >= STALL_MS;

const PlayerReceiverBridge = (props) => {
    const {
        title,
        videoId,
        paused,
        seekTo,
        playNext,
        timeMs,
        durationMs,
        volume,
        buffering,
    } = props;

    const latestProps = React.useRef(props);
    latestProps.current = props;

    // Register active player callbacks for direct control
    React.useEffect(() => {
        registerPlayerBridge({
            seekTo: (ms) => {
                if (typeof seekTo === 'function') seekTo(ms);
            },
            playNext: () => {
                if (typeof playNext === 'function') playNext();
            },
            // through the player, not the page's <video>: the desktop app plays outside the page
            onPlay: () => {
                const p = latestProps.current;
                if (p.paused && typeof p.togglePlay === 'function') p.togglePlay();
            },
            onPause: () => {
                const p = latestProps.current;
                if (!p.paused && typeof p.togglePlay === 'function') p.togglePlay();
            },
            setVolume: (volume) => {
                if (typeof latestProps.current.setVolume === 'function') latestProps.current.setVolume(volume);
            },
        });

        return () => {
            unregisterPlayerBridge();
        };
    }, [seekTo, playNext]);

    // "From the start": the player resumes by itself, so go back once this title is really loaded
    const loaded = Number.isFinite(timeMs) && durationMs > 0;
    const waiting = React.useRef(true); // false once this load was looked at: a switch must unload the old video first
    React.useEffect(() => {
        if (!loaded) {
            waiting.current = true;
        } else if (waiting.current) {
            waiting.current = false;
            if (takeStartOver(latestProps.current.metaId) && typeof seekTo === 'function') seekTo(0);
        }
    }, [loaded, videoId, seekTo]);

    // Playing, but nothing moves: a slow stream fills up first. The player says so, except when it only looks as if it plays.
    const movedAt = React.useRef(Date.now());
    const [stalled, setStalled] = React.useState(false);
    React.useEffect(() => {
        movedAt.current = Date.now();
        setStalled(false);
    }, [timeMs, paused, videoId]);
    React.useEffect(() => {
        const timer = setInterval(() => setStalled(isStalled(latestProps.current.paused, movedAt.current, Date.now())), 1000);
        return () => clearInterval(timer);
    }, []);
    const loading = !paused && (!!buffering || stalled);
    const latestLoading = React.useRef(loading);
    latestLoading.current = loading;

    // Report playback state to server
    const reportState = React.useCallback(() => {
        const s = getState();
        if (!s.isReceiverEnabled || !s.deviceId) return;
        const p = latestProps.current;
        if (p.live) return;

        const video = typeof document !== 'undefined' ? document.querySelector('video') : null;
        const volume = Number.isFinite(p.volume) ? Math.round(p.volume) : video ? Math.round(video.volume * 100) : 100;
        const muted = video ? video.muted : false;
        // Locked folder: remotes can still pause and seek, but never learn what is playing
        const hidden = isPrivatePlayback(p);

        const body = {
            targetId: s.deviceId,
            state: p.paused ? 'paused' : 'playing',
            nowPlaying: {
                title: hidden ? 'Locked folder' : (p.title || ''),
                showName: hidden ? '' : (p.showName || ''),
                type: hidden ? null : (p.type || null),
                metaId: hidden ? null : (p.metaId || null),
                videoId: hidden ? null : (p.videoId || null),
                poster: hidden ? '' : (p.poster || ''),
                streamUrl: hidden ? '' : (p.streamUrl || ''),
                timeMs: Number.isFinite(p.timeMs) ? Math.round(p.timeMs) : 0,
                durationMs: Number.isFinite(p.durationMs) ? Math.round(p.durationMs) : 0,
                paused: !!p.paused,
                loading: latestLoading.current,
                volume,
                muted,
            },
        };

        api('POST', '/api/remote/target/state', body, pm.profileHeaders()).catch(() => undefined);
    }, []);

    // Report on play/pause and time changes
    React.useEffect(() => {
        reportState();
    }, [reportState, paused, videoId, title]);

    // A jump, a new volume or loading is reported at once too, so the remote that asked for it does not show the old value
    const lastTime = React.useRef(timeMs);
    const lastVolume = React.useRef(volume);
    const lastLoading = React.useRef(loading);
    const soon = React.useRef(null);
    React.useEffect(() => {
        const jumped = Number.isFinite(timeMs) && Number.isFinite(lastTime.current) && Math.abs(timeMs - lastTime.current) > JUMP_MS;
        const louder = Number.isFinite(volume) && Number.isFinite(lastVolume.current) && volume !== lastVolume.current;
        lastTime.current = timeMs;
        const turned = loading !== lastLoading.current;
        lastVolume.current = volume;
        lastLoading.current = loading;
        if (!jumped && !louder && !turned) return;
        clearTimeout(soon.current);
        soon.current = setTimeout(reportState, 250);
    }, [reportState, timeMs, volume, loading]);
    React.useEffect(() => () => clearTimeout(soon.current), []);

    // Interval heartbeat while playing
    React.useEffect(() => {
        const timer = setInterval(reportState, REPORT_INTERVAL_MS);
        return () => {
            clearInterval(timer);
            // Report idle on player exit
            const s = getState();
            if (s.isReceiverEnabled && s.deviceId) {
                api('POST', '/api/remote/target/state', {
                    targetId: s.deviceId,
                    state: 'idle',
                    nowPlaying: null,
                }, pm.profileHeaders()).catch(() => undefined);
            }
        };
    }, [reportState]);

    return null;
};

PlayerReceiverBridge.propTypes = {
    title: PropTypes.string,
    showName: PropTypes.string,
    type: PropTypes.string,
    metaId: PropTypes.string,
    videoId: PropTypes.string,
    poster: PropTypes.string,
    streamUrl: PropTypes.string,
    timeMs: PropTypes.number,
    durationMs: PropTypes.number,
    paused: PropTypes.bool,
    buffering: PropTypes.bool,
    live: PropTypes.bool,
    seekTo: PropTypes.func,
    playNext: PropTypes.func,
    togglePlay: PropTypes.func,
    volume: PropTypes.number,
    setVolume: PropTypes.func,
};

module.exports = PlayerReceiverBridge;
