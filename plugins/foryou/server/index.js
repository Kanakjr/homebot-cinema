'use strict';
// Plugin "foryou": Netflix-style personalized recommendation rows built locally per profile.

const { kidSafe, profilePlays } = require('../../../server/sdk');
const { MIGRATIONS, createStore } = require('./store');
const { createIndexer } = require('./indexer');
const { registerRoutes } = require('./routes');

function register(ctx, { now = () => Date.now() } = {}) {
    const tmdb = ctx.services.tmdb;
    if (!tmdb || typeof tmdb.configured !== 'function' || !tmdb.configured()) {
        return ctx.disable('TMDB_API_KEY is not set');
    }

    ctx.db.migrate(MIGRATIONS);
    const store = createStore({ raw: ctx.db.raw, now, kidSafe });
    const indexer = createIndexer({
        tmdb,
        library: ctx.services.library,
        store,
        now,
        log: ctx.log,
    });

    const { rowsFor } = registerRoutes({
        app: ctx.app,
        requireProfile: ctx.auth.requireProfile,
        db: ctx.db,
        tmdb,
        library: ctx.services.library,
        store,
        indexer,
        imdbRatings: ctx.services.imdbRatings,
        // the play log is optional, and looked up when read: its plugin loads after this one
        plays: (profileId) => profilePlays(ctx.plugins.get('nowplaying'), profileId),
        seedDir: ctx.dataDir,
        now,
        log: ctx.log,
    });

    return { store, indexer, rowsFor };
}

module.exports = { register };
