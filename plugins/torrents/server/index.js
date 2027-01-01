'use strict';
// Plugin "torrents": Prowlarr-backed multi-indexer search, season packs, weekly Popular/Trending charts,
// persistent magnet cache, swarm probing, pack episode listing, and staging->library organizer.

const { createProwlarrClient } = require('./prowlarr');
const { createChartsClient } = require('./charts');
const { createSettingsStore } = require('./settings');
const { createTrendingService } = require('./trending');
const { createStagingService } = require('./staging');
const { createPackFilesClient } = require('./pack_files');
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
    `CREATE TABLE IF NOT EXISTS torrents_magnets (
        info_url TEXT PRIMARY KEY,
        magnet_url TEXT NOT NULL,
        info_hash TEXT,
        resolved_at INTEGER NOT NULL
    );`,
];

function register(ctx) {
    const url = ctx.config.get('PROWLARR_URL', '');
    const apiKey = ctx.config.get('PROWLARR_API_KEY', '');
    if (!url || !apiKey) {
        return ctx.disable('PROWLARR_URL or PROWLARR_API_KEY not set');
    }

    ctx.db.migrate(MIGRATIONS);

    const prowlarr = createProwlarrClient({ url, apiKey, log: ctx.log });
    const charts = createChartsClient({
        chartsJson: ctx.config.get('TORRENTS_CHARTS_JSON', ''),
        solverUrl: ctx.config.get('TORRENTS_SOLVER_URL', ''),
        raw: ctx.db.raw,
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
    const staging = createStagingService({
        downloadsManager: ctx.services.downloads,
        library: ctx.services.library,
        settings,
        events: ctx.events,
        hooks: ctx.hooks,
        log: ctx.log,
    });
    const packFiles = createPackFilesClient({
        host: ctx.config.get('STREMIO_SERVER_HOST', 'stremio-streaming-server'),
        port: ctx.config.int('STREMIO_SERVER_PORT', 11470),
    });

    registerTorrentsRoutes(ctx.app, {
        prowlarr,
        charts,
        trending,
        settings,
        staging,
        packFiles,
        auth: ctx.auth,
        downloadsManager: ctx.services.downloads,
        library: ctx.services.library,
        quality: ctx.services.quality,
        probeMany: ctx.services.probeMany,
        db: ctx.db,
        log: ctx.log,
    });

    // Warm only empty charts shortly after boot; scheduled refreshes (default 6h) respect activity.busy().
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

    // Background staging check: only auto-organizes when admin explicitly sets organizeMode to 'move' or 'hardlink'.
    const stagingTimer = setInterval(async () => {
        try {
            const mode = settings.get().organizeMode;
            if (mode === 'move' || mode === 'hardlink') {
                const plan = staging.planStaged();
                if (plan.items.length > 0) await staging.organize();
            }
        } catch (e) {
            if (e.message !== 'already_running') ctx.log.warn('staging auto-check failed:', e.message);
        }
    }, 2 * 60 * 1000);
    if (typeof stagingTimer.unref === 'function') stagingTimer.unref();

    return { prowlarr, charts, trending, settings, staging, packFiles };
}

module.exports = { register };
