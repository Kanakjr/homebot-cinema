'use strict';
// Plugin "foryou": Netflix-style personalized recommendation rows built locally per profile.

const { kidSafe } = require('../../../server/sdk');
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

    registerRoutes({
        app: ctx.app,
        requireProfile: ctx.auth.requireProfile,
        db: ctx.db,
        tmdb,
        library: ctx.services.library,
        store,
        indexer,
        now,
        log: ctx.log,
    });

    return { store, indexer };
}

module.exports = { register };
