// Injected at document start (main frame only): the web UI reads `chrome.webview`
// ONCE when src/common/Platform/shell/useShell.ts is imported, so this must run first.
// Port of desktop/src-tauri/src/shell_shim.js for iPadOS (section 5.2).
(function () {
    if (window.__shellShimInstalled) return;
    window.__shellShimInstalled = true;

    window.cinemaNative = {
        platform: 'ipados',
        version: 1,
        features: {
            pip: __PIP_SUPPORTED__,
            airplay: __AIRPLAY_SUPPORTED__,
            backgroundDownloads: __BG_DOWNLOADS_SUPPORTED__,
            metalfx: __METALFX_SUPPORTED__
        }
    };

    function applyShellDatasetAndCSS() {
        if (!document.documentElement) return;
        document.documentElement.dataset.shell = 'ipados';
        if (!document.getElementById('__cinema-ipados-callout')) {
            var style = document.createElement('style');
            style.id = '__cinema-ipados-callout';
            style.textContent = ":root[data-shell='ipados'] *:not(input):not(textarea){ -webkit-touch-callout: none; }";
            (document.head || document.documentElement).appendChild(style);
        }
    }

    if (document.documentElement) {
        applyShellDatasetAndCSS();
    } else {
        document.addEventListener('DOMContentLoaded', applyShellDatasetAndCSS);
    }

    var listeners = [];

    function send(msg) {
        try {
            var handler = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.shell;
            if (!handler || typeof handler.postMessage !== 'function') {
                console.error('[shell shim] webkit shell handler is not available on this page');
                return;
            }
            handler.postMessage(msg);
        } catch (e) {
            console.error('[shell shim]', e);
        }
    }

    // Define window.qt so stremio-video skips the server probe and HLS transcode; native mpv plays directly.
    if (typeof window.qt === 'undefined') window.qt = {};

    window.chrome = window.chrome || {};
    window.chrome.webview = {
        postMessage: function (msg) { send(typeof msg === 'string' ? msg : JSON.stringify(msg)); },
        addEventListener: function (type, cb) { if (type === 'message') listeners.push(cb); },
        removeEventListener: function (type, cb) { listeners = listeners.filter(function (l) { return l !== cb; }); }
    };

    // Offline API bridge (version 2). Native handler is wired in Phase 3; presence matches desktop contract.
    var offlineListeners = [];
    var offlineLast = null;
    function offlineCall(method, arg) {
        send(JSON.stringify({ id: 0, type: 6, args: [method, arg || {}] }));
    }
    if (__OFFLINE_BRIDGE_ENABLED__) {
        window.cinemaDesktop = window.cinemaDesktop || {};
        window.cinemaDesktop.offline = {
            version: 2,
            add: function (items) { offlineCall('offline-add', { items: items }); },
            cancel: function (id) { offlineCall('offline-cancel', { id: id }); },
            open: function () { offlineCall('offline-open'); },
            sync: function () { offlineCall('offline-sync'); },
            subscribe: function (cb) {
                offlineListeners.push(cb);
                if (offlineLast) { try { cb(offlineLast); } catch (e) { console.error('[offline]', e); } }
                return function () { offlineListeners = offlineListeners.filter(function (l) { return l !== cb; }); };
            }
        };
    }
    window.__cinemaOfflineDispatch = function (json) {
        try {
            offlineLast = typeof json === 'string' ? JSON.parse(json) : json;
        } catch (e) {
            return;
        }
        offlineListeners.slice().forEach(function (l) {
            try { l(offlineLast); } catch (e) { console.error('[offline] listener failed', e); }
        });
    };

    function formatAudioTrack(track) {
        var codecMap = {
            'eac3': 'E-AC3', 'ac3': 'AC3', 'truehd': 'TrueHD', 'dts': 'DTS',
            'dts-hd ma': 'DTS-HD MA', 'aac': 'AAC', 'flac': 'FLAC', 'opus': 'Opus',
            'mp3': 'MP3', 'vorbis': 'Vorbis'
        };
        var rawCodec = (track.codec || '').toLowerCase();
        var codec = codecMap[rawCodec] || (rawCodec ? rawCodec.toUpperCase() : '');
        var channels = '';
        var chCount = track['demux-channel-count'] || track['audio-channels'];
        if (track['demux-channels']) {
            channels = String(track['demux-channels']).replace(/\(.*\)/, '').trim();
        } else if (chCount === 8) {
            channels = '7.1';
        } else if (chCount === 6) {
            channels = '5.1';
        } else if (chCount === 2) {
            channels = 'Stereo';
        } else if (chCount === 1) {
            channels = 'Mono';
        }

        var title0 = track.title || '';
        var tags = [];
        if (codec) tags.push(codec);
        if (channels && (!codec || !codec.includes(channels))) tags.push(channels);
        if (track['hearing-impaired'] && !/\bsdh\b/i.test(title0)) tags.push('SDH');

        var tagStr = tags.join(' ');
        if (track.title) {
            var title = track.title.trim();
            if (tagStr && !title.toLowerCase().includes(rawCodec) && !title.includes(tagStr)) {
                return title + (tagStr ? ' · ' + tagStr : '');
            }
            return title;
        }
        return tagStr;
    }

    function formatSubTrack(track) {
        var isSdh = track['hearing-impaired'] || (track.title && /\b(sdh|cc)\b/i.test(track.title));
        var isForced = track.forced || (track.title && /\bforced\b/i.test(track.title));
        var rawCodec = (track.codec || '').toLowerCase();
        var codecBadge = (rawCodec === 'pgs' || rawCodec === 'hdmv_pgs_subtitle') ? 'PGS' : '';

        var tags = [];
        if (track.title) {
            var cleanTitle = track.title.trim();
            if (cleanTitle) tags.push(cleanTitle);
        }
        if (isForced && (!track.title || !/\bforced\b/i.test(track.title))) tags.push('Forced');
        if (isSdh && (!track.title || !/\b(sdh|cc)\b/i.test(track.title))) tags.push('SDH');
        if (codecBadge && (!track.title || !track.title.includes(codecBadge))) tags.push(codecBadge);

        if (tags.length > 0) {
            return tags.join(' · ');
        }
        return track.lang ? 'Embedded' : '';
    }

    window.__shellDispatch = function (json) {
        try {
            var obj = typeof json === 'string' ? JSON.parse(json) : json;
            if (obj && obj.type === 1 && Array.isArray(obj.args) && obj.args[0] === 'mpv-prop-change') {
                var payload = obj.args[1];
                if (payload && payload.name === 'track-list' && Array.isArray(payload.data)) {
                    window.__mpvTrackList = payload.data;
                    payload.data.forEach(function (t) {
                        if (t.type === 'audio') {
                            t.title = formatAudioTrack(t);
                        } else if (t.type === 'sub') {
                            t.title = formatSubTrack(t);
                        }
                    });
                    if (typeof json === 'string') {
                        json = JSON.stringify(obj);
                    }
                }
            }
        } catch (e) {
            // pass through raw json if parsing fails
        }

        listeners.slice().forEach(function (l) {
            try { l({ data: json }); } catch (e) { console.error('[shell shim] listener failed', e); }
        });
    };

    // Suppress native WebKit context menu / long-press callout on non-input elements.
    window.addEventListener('contextmenu', function (e) {
        if (e.shiftKey) return;
        var target = e.target;
        var isInput = target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);
        var hasSelection = window.getSelection && window.getSelection().toString().length > 0;
        if (!isInput && !hasSelection) {
            e.preventDefault();
        }
    }, true);
})();
