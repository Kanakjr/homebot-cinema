// Copyright (C) 2017-2026 HomeBot Cinema
// Wraps @stremio/stremio-video's ShellVideo (swapped in via webpack.config.js).
// Upstream ShellVideo drops `duration` to `null` forever whenever mpv refines a VOD duration upward by even 1 second
// because `(avgDuration + intDuration) >> 1` floors toward the old value and never catches up — which disables the
// SeekBar (`canSeek = false`) on longer VBR/MKV/TS/MP4 streams. This wrapper preserves valid finite durations and only
// suppresses `duration` when repeated monotonic growth indicates a live DVR stream.

const EventEmitter = require('eventemitter3');
const UpstreamShellVideo = require('@stremio/stremio-video/src/ShellVideo/ShellVideo');

const MIN_SEED_DURATION_SEC = 30;
const LIVE_GROWTH_STREAK = 6;
const EOF_END_TOLERANCE_MS = 60000;

function ShellVideo(options = {}) {
    const realIpc = options.shellTransport;
    if (!realIpc || typeof realIpc.on !== 'function') {
        return new UpstreamShellVideo(options);
    }

    const proxyIpc = new EventEmitter();
    proxyIpc.send = (...args) => realIpc.send(...args);

    const events = new EventEmitter();
    let destroyed = false;
    let durationMs = null;
    let timeMs = null;
    let upstreamSeeded = false;
    let prevIntDuration = 0;
    let growthStreak = 0;
    let liveStream = false;
    let durationObserved = false;

    const resetDurationState = () => {
        durationMs = null;
        timeMs = null;
        upstreamSeeded = false;
        prevIntDuration = 0;
        growthStreak = 0;
        liveStream = false;
    };

    const emitDuration = () => {
        if (durationObserved) events.emit('propChanged', 'duration', durationMs);
    };

    const onMpvPropChange = (args) => {
        if (!args || typeof args.name !== 'string') return;
        if (args.name === 'time-pos') {
            if (typeof args.data !== 'number' || !Number.isFinite(args.data)) return;
            timeMs = Math.round(args.data * 1000);
            proxyIpc.emit('mpv-prop-change', args);
            return;
        }
        if (args.name === 'duration') {
            if (typeof args.data !== 'number' || !Number.isFinite(args.data) || args.data <= 0) return;
            const intDur = Math.floor(args.data);
            if (prevIntDuration > 0 && intDur > prevIntDuration) growthStreak += 1;
            else if (intDur !== prevIntDuration) growthStreak = 0;
            prevIntDuration = intDur;

            if (growthStreak >= LIVE_GROWTH_STREAK) {
                liveStream = true;
                if (durationMs !== null) {
                    durationMs = null;
                    emitDuration();
                }
                return;
            }
            if (liveStream) return;

            const nextMs = Math.round(args.data * 1000);
            const changed = durationMs !== nextMs;
            durationMs = nextMs;
            if (!upstreamSeeded) {
                upstreamSeeded = true;
                proxyIpc.emit('mpv-prop-change', {
                    name: 'duration',
                    data: Math.max(MIN_SEED_DURATION_SEC, args.data),
                });
            } else if (changed) {
                emitDuration();
            }
            return;
        }
        proxyIpc.emit('mpv-prop-change', args);
    };

    const onMpvEventEnded = (args) => {
        if (args && !args.error && (!args.reason || args.reason === 'eof' || args.reason === 'other')) {
            if (durationMs !== null && timeMs !== null && timeMs + EOF_END_TOLERANCE_MS < durationMs) {
                return;
            }
        }
        proxyIpc.emit('mpv-event-ended', args);
    };

    const onMpvVideoReady = (args) => {
        proxyIpc.emit('mpv-event-video-ready', args);
    };

    realIpc.on('mpv-prop-change', onMpvPropChange);
    realIpc.on('mpv-event-ended', onMpvEventEnded);
    realIpc.on('mpv-event-video-ready', onMpvVideoReady);

    const upstream = new UpstreamShellVideo({ ...options, shellTransport: proxyIpc });

    upstream.on('propValue', (propName, value) => {
        events.emit('propValue', propName, propName === 'duration' ? durationMs : value);
    });
    upstream.on('propChanged', (propName, value) => {
        events.emit('propChanged', propName, propName === 'duration' ? durationMs : value);
    });
    upstream.on('ended', () => events.emit('ended'));
    upstream.on('error', (err) => events.emit('error', err));
    upstream.on('subtitlesTrackLoaded', (track) => events.emit('subtitlesTrackLoaded', track));

    this.on = (eventName, listener) => {
        if (destroyed) throw new Error('Video is destroyed');
        events.on(eventName, listener);
    };

    this.dispatch = (action) => {
        if (destroyed) throw new Error('Video is destroyed');
        if (action && action.type === 'observeProp' && action.propName === 'duration') {
            durationObserved = true;
        }
        if (action && action.type === 'command') {
            if (action.commandName === 'load' || action.commandName === 'unload') {
                resetDurationState();
            } else if (action.commandName === 'destroy') {
                destroyed = true;
                resetDurationState();
                if (typeof realIpc.off === 'function') {
                    realIpc.off('mpv-prop-change', onMpvPropChange);
                    realIpc.off('mpv-event-ended', onMpvEventEnded);
                    realIpc.off('mpv-event-video-ready', onMpvVideoReady);
                }
                upstream.dispatch(action);
                events.removeAllListeners();
                return;
            }
        }
        upstream.dispatch(action);
    };
}

ShellVideo.canPlayStream = UpstreamShellVideo.canPlayStream;
ShellVideo.manifest = UpstreamShellVideo.manifest;

module.exports = ShellVideo;
