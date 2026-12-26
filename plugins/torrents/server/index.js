'use strict';
// Plugin "torrents": Prowlarr-backed multi-indexer search, season packs, and Popular / Trending charts.

const { createProwlarrClient } = require('./prowlarr');
const { createChartsClient } = require('./charts');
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
    const charts = createChartsClient({
        chartsJson: ctx.config.get('TORRENTS_CHARTS_JSON', ''),
        solverUrl: ctx.config.get('TORRENTS_SOLVER_URL', ''),
    });
    const settings = createSettingsStore({ raw: ctx.db.raw, config: ctx.config });
    const trending = createTrendingService({
        prowlarr,
        charts,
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
        charts,
        trending,
        settings,
        auth: ctx.auth,
        downloadsManager: ctx.services.downloads,
        db: ctx.db,
        log: ctx.log,
    });

    // Warm any empty chart cache right away (even during the 10-minute boot quiet window).
    // Scheduled refreshes (default every 6 hours) respect activity.busy().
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
        const missing = trending.getCategories().filter((c) => !trending.readCache(c.id).updatedAt);
        if (missing.length) {
            ctx.log.info(`Warming ${missing.length} empty chart(s): ${missing.map((m) => m.id).join(', ')}`);
            for (const c of missing) {
                try {
                    await trending.refreshCategory(c.id);
                } catch (e) {
                    ctx.log.warn(`boot warm failed for ${c.id}:`, e.message);
                }
            }
        }
        scheduleNext();
    }, 10 * 1000);
    if (typeof warmTimer.unref === 'function') warmTimer.unref();

    return { prowlarr, charts, trending, settings };
}

module.exports = { register };
