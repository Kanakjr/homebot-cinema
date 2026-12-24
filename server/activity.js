'use strict';
// Is the server serving video or converting it right now? Background work (plugins: ctx.services.activity) waits while it is.

// media bytes (library files, torrents, HLS transcodes) and the player's heartbeat; polls of stats and settings do not count
const PLAYBACK_RE = /^\/(api\/downloads\/stream\/|(streaming\/)?(hlsv2\/|[0-9a-f]{40}\/(?!(\d+\/)?stats\.json)))/i;

/** converting: () => true while the server runs a conversion of its own. */
function createActivity({ converting = () => false, quietMs = 10 * 60 * 1000, now = Date.now } = {}) {
    let open = 0;
    let last = now(); // just started: somebody may be in the middle of an episode

    function middleware(req, res, next) {
        const heartbeat = req.method === 'POST' && /^\/api\/nowplaying(\?|$)/.test(req.originalUrl);
        if (heartbeat || PLAYBACK_RE.test(req.originalUrl)) {
            open++;
            last = now();
            res.once('close', () => {
                open--;
                last = now();
            });
        }
        next();
    }

    const busy = () => open > 0 || now() - last < quietMs || converting();

    return { middleware, busy };
}

module.exports = { createActivity, PLAYBACK_RE };
