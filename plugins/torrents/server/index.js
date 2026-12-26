'use strict';
// Plugin "torrents": Prowlarr-backed multi-indexer search, season packs, and swarm-ranked Popular / Trending charts.

const { createProwlarrClient } = require('./prowlarr');
const { createSettingsStore } = require('./settings');
const { createTrendingService } = require('./trending');
const { registerTorrentsRoutes } = require('./routes');

const MIGRATIONS = [
    `CREATE TABLE IF NOT EXISTS torrents_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
    );`,
    `CREATE TABLE IF NOT EXISTS torrents_trending (
        category TEXT PRIMARY KEY,
        payload TEXT NOT NULL,
        updated_at TEXT NOT NULL
    );`,
];

function register(ctx) {
    const url = ctx.config.get('PROWLARR_URL', '');
    const apiKey = ctx.config.get('PROWLARR_API_KEY', '');
    if (!url || !apiKey) {
        return ctx.disable('PROWLARR_URL or PROWLARR_API_KEY not set');
    }

    ctx.db.migrate(MIGRATIONS);

    const prowlarr = createProwlarrClient({ url, apiKey });
    const settings = createSettingsStore({ raw: ctx.db.raw, config: ctx.config });
    const trending = createTrendingService({
        prowlarr,
        raw: ctx.db.raw,
        settings,
        tmdb: ctx.services.tmdb,
        imdbRatings: ctx.services.imdbRatings,
        library: ctx.services.library,
        activity: ctx.services.activity,
        log: ctx.log,
    });

    registerTorrentsRoutes(ctx.app, {
        prowlarr,
        trending,
        settings,
        auth: ctx.auth,
        downloadsManager: ctx.services.downloads,
        db: ctx.db,
        log: ctx.log,
    });

    // Warm the trending cache after boot and refresh periodically when no playback is active.
    let timer = null;
    const scheduleNext = () => {
        if (timer) clearTimeout(timer);
        const ms = Math.max(15, settings.get().refreshMinutes) * 60 * 1000;
        timer = setTimeout(async () => {
            await trending.refreshAll({ force: false });
            scheduleNext();
        }, ms);
        if (typeof timer.unref === 'function') timer.unref();
    };
    const warmTimer = setTimeout(async () => {
        const cached = trending.readCache('movies');
        if (!cached.updatedAt) {
            ctx.log.info('Warming Popular/Trending cache from Prowlarr...');
            await trending.refreshAll({ force: false });
        }
        scheduleNext();
    }, 20 * 1000);
    if (typeof warmTimer.unref === 'function') warmTimer.unref();

    return { prowlarr, trending, settings };
}

module.exports = { register };
