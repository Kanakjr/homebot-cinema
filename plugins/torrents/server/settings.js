'use strict';
// Admin-configurable settings for plugins/torrents stored in SQLite (table torrents_settings).

const path = require('path');

const DEFAULT_STAGING = '/downloads/cinema';
const DEFAULT_MOVIES = '/Movies';
const DEFAULT_TV = '/TV';
const ORGANIZE_MODES = ['preview', 'move', 'hardlink'];

function sanitizeDir(val, fallback) {
    if (val === undefined || val === null || val === '') return fallback;
    const s = String(val).trim();
    if (!s.startsWith('/')) throw Object.assign(new Error('Folder path must be absolute (start with /)'), { status: 400 });
    if (s.includes('\0')) throw Object.assign(new Error('Invalid folder path'), { status: 400 });
    const norm = path.posix.normalize(s).replace(/\/+$/, '') || '/';
    if (norm === '/') throw Object.assign(new Error('Root folder / is not allowed'), { status: 400 });
    return norm;
}

function createSettingsStore({ raw, config }) {
    const defaults = {
        stagingDir: sanitizeDir(config.get('TORRENTS_STAGING_DIR', DEFAULT_STAGING), DEFAULT_STAGING),
        moviesDir: sanitizeDir(config.get('LIBRARY_MOVIES_DIR', DEFAULT_MOVIES), DEFAULT_MOVIES),
        tvDir: sanitizeDir(config.get('LIBRARY_TV_DIR', DEFAULT_TV), DEFAULT_TV),
        refreshMinutes: Math.max(15, Math.min(1440, config.int('TORRENTS_REFRESH_MINUTES', 360))),
        minSeeders: Math.max(0, Math.min(500, config.int('TORRENTS_MIN_SEEDERS', 2))),
        organizeMode: ORGANIZE_MODES.includes(config.get('TORRENTS_ORGANIZE_MODE', 'preview'))
            ? config.get('TORRENTS_ORGANIZE_MODE', 'preview')
            : 'preview',
        minFreeGB: Math.max(0, Math.min(500, config.int('TORRENTS_MIN_FREE_GB', 2))),
    };

    function getRawMap() {
        const rows = raw.prepare('SELECT key, value FROM torrents_settings').all();
        const out = {};
        for (const r of rows) out[r.key] = r.value;
        return out;
    }

    function get() {
        const map = getRawMap();
        const refreshRaw = Number(map.refreshMinutes);
        const minSeedsRaw = Number(map.minSeeders);
        const minFreeRaw = Number(map.minFreeGB);
        return {
            stagingDir: map.stagingDir || defaults.stagingDir,
            moviesDir: map.moviesDir || defaults.moviesDir,
            tvDir: map.tvDir || defaults.tvDir,
            refreshMinutes: Number.isFinite(refreshRaw) && refreshRaw >= 15 && refreshRaw <= 1440 ? refreshRaw : defaults.refreshMinutes,
            minSeeders: Number.isFinite(minSeedsRaw) && minSeedsRaw >= 0 && minSeedsRaw <= 500 ? minSeedsRaw : defaults.minSeeders,
            organizeMode: ORGANIZE_MODES.includes(map.organizeMode) ? map.organizeMode : defaults.organizeMode,
            minFreeGB: Number.isFinite(minFreeRaw) && minFreeRaw >= 0 && minFreeRaw <= 500 ? minFreeRaw : defaults.minFreeGB,
        };
    }

    function update(patch = {}) {
        const next = get();
        if (patch.stagingDir !== undefined) next.stagingDir = sanitizeDir(patch.stagingDir, defaults.stagingDir);
        if (patch.moviesDir !== undefined) next.moviesDir = sanitizeDir(patch.moviesDir, defaults.moviesDir);
        if (patch.tvDir !== undefined) next.tvDir = sanitizeDir(patch.tvDir, defaults.tvDir);
        if (patch.refreshMinutes !== undefined) {
            const n = Number(patch.refreshMinutes);
            if (!Number.isInteger(n) || n < 15 || n > 1440) {
                throw Object.assign(new Error('refreshMinutes must be an integer between 15 and 1440'), { status: 400 });
            }
            next.refreshMinutes = n;
        }
        if (patch.minSeeders !== undefined) {
            const n = Number(patch.minSeeders);
            if (!Number.isInteger(n) || n < 0 || n > 500) {
                throw Object.assign(new Error('minSeeders must be an integer between 0 and 500'), { status: 400 });
            }
            next.minSeeders = n;
        }
        if (patch.organizeMode !== undefined) {
            const m = String(patch.organizeMode).toLowerCase();
            if (!ORGANIZE_MODES.includes(m)) {
                throw Object.assign(new Error('organizeMode must be preview, move, or hardlink'), { status: 400 });
            }
            next.organizeMode = m;
        }
        if (patch.minFreeGB !== undefined) {
            const n = Number(patch.minFreeGB);
            if (!Number.isFinite(n) || n < 0 || n > 500) {
                throw Object.assign(new Error('minFreeGB must be between 0 and 500'), { status: 400 });
            }
            next.minFreeGB = n;
        }
        const now = new Date().toISOString();
        const stmt = raw.prepare(
            'INSERT INTO torrents_settings (key, value, updated_at) VALUES (?, ?, ?) '
            + 'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
        );
        for (const [k, v] of Object.entries(next)) {
            stmt.run(k, String(v), now);
        }
        return next;
    }

    return { get, update, defaults, ORGANIZE_MODES };
}

module.exports = { createSettingsStore, sanitizeDir, ORGANIZE_MODES };
