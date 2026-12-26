'use strict';
// Plugin "tidy": rename and organize the videos already in the library. Admin only, never by itself: preview, apply, undo.

const fs = require('fs');
const path = require('path');
const { buildPlan, TRASH } = require('./plan');

const KEEP_MS = 30 * 24 * 3600 * 1000;
const META = 'https://v3-cinemeta.strem.io/meta/series/';

async function fetchJson(url) {
    const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
}

function register(ctx, { getJson = fetchJson, now = () => Date.now() } = {}) {
    const { library, downloads } = ctx.services;
    const raw = ctx.db.raw;
    ctx.db.migrate([`CREATE TABLE tidy_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        moves TEXT NOT NULL,
        undone_at INTEGER,
        purged_at INTEGER
    )`]);
    let working = false;

    async function plan() {
        let torrents;
        try {
            torrents = await downloads.transmission.getTorrents(['name', 'downloadDir', 'files']);
        } catch (_) {
            throw Object.assign(new Error('transmission_unreachable'), { status: 503 }); // cannot tell which files it still holds
        }
        const names = new Map();
        const episodeNames = (imdbId) => {
            if (!names.has(imdbId)) {
                names.set(imdbId, getJson(`${META}${imdbId}.json`).then((d) => {
                    const videos = (d && d.meta && d.meta.videos) || [];
                    if (!videos.length) throw new Error('no episodes');
                    return new Map(videos.map((v) => [`${v.season}:${v.episode ?? v.number}`, v.name || v.title || '']));
                }));
                names.get(imdbId).catch(() => null); // the planner reports it
            }
            return names.get(imdbId);
        };
        return buildPlan({ library, torrents, converting: downloads.remuxingJobs || new Set(), episodeNames, now: now() });
    }

    const save = (id, moves) => raw.prepare('UPDATE tidy_runs SET moves = ? WHERE id = ?').run(JSON.stringify(moves), id);

    async function apply(ids) {
        const p = await plan();
        if (library.scanning) throw Object.assign(new Error('scan_running'), { status: 409 });
        // a unit's id covers its exact moves, so only what the admin saw can run
        const chosen = p.units.filter((u) => ids.includes(u.id));
        const failed = ids.length - chosen.length > 0 ? [{ name: null, error: 'changed_since_preview' }] : [];
        if (!chosen.length) return { runId: null, titles: 0, moved: 0, failed };
        const runId = raw.prepare('INSERT INTO tidy_runs (at, moves) VALUES (?, ?) RETURNING id').get(now(), '[]').id;
        // the trash name also holds the time: a new database starts its ids at 1 again
        const trash = `${path.sep}${TRASH}${path.sep}`;
        const place = (to) => to.replace(`${trash}RUN${path.sep}`, `${trash}${now()}-${runId}${path.sep}`);
        let done = [];
        let titles = 0;
        for (const u of chosen) {
            const moves = u.moves.map((m) => ({ from: m.from, to: place(m.to), kind: m.kind }));
            save(runId, [...done, ...moves]); // written first: a crash in the middle can still be undone
            try {
                library.moveFiles(moves);
                done = [...done, ...moves];
                titles += 1;
            } catch (e) {
                ctx.log.warn(`could not tidy "${u.name}": ${e.message}`);
                failed.push({ name: u.name, error: e.message });
                save(runId, done);
            }
        }
        if (!done.length) raw.prepare('DELETE FROM tidy_runs WHERE id = ?').run(runId);
        return { runId: done.length ? runId : null, titles, moved: done.length, failed };
    }

    function undo(id) {
        const run = raw.prepare('SELECT * FROM tidy_runs WHERE id = ? AND undone_at IS NULL AND purged_at IS NULL').get(id);
        if (!run) return null;
        // files deleted, or moved again, since then are left as they are
        const back = JSON.parse(run.moves).filter((m) => fs.existsSync(m.to)).reverse().map((m) => ({ from: m.to, to: m.from }));
        const total = JSON.parse(run.moves).length;
        if (back.length) library.moveFiles(back);
        raw.prepare('UPDATE tidy_runs SET undone_at = ? WHERE id = ?').run(now(), id);
        return { restored: back.length, missing: total - back.length };
    }

    /** Deletes the junk of runs older than 30 days. Only files a run recorded, only inside a trash folder. */
    function purge() {
        for (const run of raw.prepare('SELECT * FROM tidy_runs WHERE purged_at IS NULL AND at < ?').all(now() - KEEP_MS)) {
            const junk = run.undone_at ? [] : JSON.parse(run.moves).filter((m) => m.kind === 'junk');
            let complete = true;
            for (const m of junk) {
                const root = library.rootOf(m.to);
                if (!root || !fs.existsSync(root.path)) { complete = false; continue; } // the drive is away: next time
                if (!m.to.startsWith(path.join(root.path, TRASH) + path.sep)) continue;
                try { fs.unlinkSync(m.to); } catch (e) { if (e.code !== 'ENOENT') complete = false; }
            }
            library.removeEmptyDirs(junk.map((m) => m.to));
            if (complete) raw.prepare('UPDATE tidy_runs SET purged_at = ? WHERE id = ?').run(now(), run.id);
        }
    }
    const sweep = () => { try { purge(); } catch (e) { ctx.log.warn('emptying the trash failed:', e.message); } };
    setTimeout(sweep, 5 * 60 * 1000).unref();
    setInterval(sweep, 24 * 3600 * 1000).unref();

    const route = (fn) => async (req, res) => {
        try {
            const out = await fn(req);
            if (out === null) return res.status(404).json({ error: 'not_found' });
            res.json(out);
        } catch (e) {
            if (!e.status) ctx.log.error(e);
            res.status(e.status || 500).json({ error: e.message });
        }
    };
    const alone = (fn) => async (req) => {
        if (working) throw Object.assign(new Error('already_running'), { status: 409 });
        working = true;
        try { return await fn(req); } finally { working = false; }
    };
    const admin = ctx.auth.requireAdmin;
    ctx.app.get('/api/tidy/plan', admin, route(plan));
    ctx.app.post('/api/tidy/apply', admin, route(alone(async (req) => {
        const ids = req.body && Array.isArray(req.body.units) ? [...new Set(req.body.units.filter((x) => typeof x === 'string'))] : [];
        if (!ids.length) throw Object.assign(new Error('nothing_chosen'), { status: 400 });
        const out = await apply(ids);
        ctx.db.audit(req.login.email, null, 'tidy.apply', { run: out.runId, titles: out.titles, moved: out.moved });
        return out;
    })));
    ctx.app.get('/api/tidy/runs', admin, route(() => ({
        runs: raw.prepare('SELECT * FROM tidy_runs ORDER BY id DESC LIMIT 20').all().map((r) => {
            const moves = JSON.parse(r.moves);
            const junk = moves.filter((m) => m.kind === 'junk').length;
            return { id: r.id, at: r.at, moved: moves.length - junk, junk, undone: !!r.undone_at, canUndo: !r.undone_at && !r.purged_at };
        }),
    })));
    ctx.app.post('/api/tidy/runs/:id(\\d+)/undo', admin, route(alone(async (req) => {
        const out = undo(Number(req.params.id));
        if (out) ctx.db.audit(req.login.email, null, 'tidy.undo', { run: Number(req.params.id), ...out });
        return out;
    })));
    return { plan, apply, undo, purge };
}

module.exports = { register };
