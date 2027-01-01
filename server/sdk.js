'use strict';
// The plugin SDK: the pure core helpers a plugin's server code may require. Live objects (library, downloads, db, auth,
// hooks...) come through ctx in register(ctx) instead. Plugins never require other core files: keep this surface small,
// stable and documented (docs/plugins.md); the boundary test (server/test/boundaries.nt.js) enforces it.

const grab = require('./grabber/grab');
const sentinelState = require('./sentinel_state');
const { cleanStream } = require('./grabber/routes');
const { kidSafe, MAX_PAGE } = require('./tmdb');
const { parseHistory, profileHistory, mergePlays, profilePlays } = require('./watch_history');
const { savedItems, saveItem } = require('./profile_library');
const { isInsideRoots, mediaRoots } = require('./media_paths');
const { parseName, parseMediaPath, normTitle, isVideoFile } = require('./library/parse');
const quality = require('./grabber/quality');
const { parseStreamInfo } = require('./grabber/stream_info');
const { DEFAULT_TRACKERS } = require('./grabber/magnet');

/**
 * For an async Express handler with no try of its own: Express 4 does not see a rejected promise, and an unhandled one stops
 * the server. The error goes to Express, which logs it and answers 500.
 */
const asyncRoute = (fn) => (req, res, next) => fn(req, res, next).catch(next);

module.exports = {
    asyncRoute,
    /** pick the best live release for a quality profile and queue it (shared with the Save button and Sentinel) */
    chooseRelease: grab.chooseRelease,
    queueRelease: grab.queueRelease,
    /** stream objects from an addon, cleaned to the fields the UI and AI use */
    cleanStream,
    /** Sentinel monitor scopes ('new' | 'seasons' | 'all') */
    normalizeScope: sentinelState.normalizeScope,
    scopeLabel: sentinelState.scopeLabel,
    /** TMDB helpers (the client itself is ctx.services.tmdb) */
    kidSafe,
    TMDB_MAX_PAGE: MAX_PAGE,
    /** per-profile watch history from the synced stremio-core buckets */
    parseHistory,
    profileHistory,
    mergePlays,
    profilePlays,
    /** the titles a profile has saved, from the same buckets (stremio-core library items) */
    savedItems,
    /** save a title to a profile's library ('added' | 'already_saved') */
    saveItem,
    /** file paths must stay inside the media roots */
    isInsideRoots,
    mediaRoots,
    /** how the library reads file and folder names */
    parseName,
    parseMediaPath,
    normTitle,
    isVideoFile,
    /** quality-profile matching (reused by plugins/torrents for Best Match badges) */
    evaluateQuality: quality.evaluate,
    pickBestQuality: quality.pickBest,
    parseStreamInfo,
    /** public fallback trackers used when a magnet/infoHash carries none */
    DEFAULT_TRACKERS,
};
