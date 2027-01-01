'use strict';
// HTTP API of the Locked folder. Everything except /stream and /progress needs the admin login on the unlocked owner
// profile (ctx.auth.requireAdmin) AND an unlock session (X-Vault-Token header).
// /stream needs a signed grant for that file, bound to the same login, while its session is unlocked: mpv in the Mac app
// only carries the Cloudflare login cookie, not the profile cookies. Every response is `private, no-store`.

const fs = require('fs');
const path = require('path');
const { asyncRoute } = require('../../../server/sdk');
const S = require('./secrets');
const {
    VIDEO, extOf, webPlayable, isSafeName, normalizeRelFolder,
    resolveInside, resolveDirInside, sidecarsFor, sendFile,
} = require('./media');

function moveFileWithSidecars(root, src, destDir, destName) {
    const dest = path.join(destDir, destName);
    if (fs.existsSync(dest)) return { ok: false, error: 'already_exists' };
    const oldBase = src.slice(0, src.length - path.extname(src).length);
    const newBase = dest.slice(0, dest.length - path.extname(dest).length);
    const sidecars = sidecarsFor(root, src);
    try {
        fs.renameSync(src, dest);
    } catch (_) {
        return { ok: false, error: 'move_failed' };
    }
    for (const side of sidecars) {
        const suffix = side.slice(oldBase.length);
        const sideDest = `${newBase}${suffix}`;
        if (!fs.existsSync(sideDest)) {
            try { fs.renameSync(side, sideDest); } catch (_) { /* best effort */ }
        }
    }
    return { ok: true, dest };
}

function shuffleInPlace(arr) {
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
}

function registerRoutes({ app, auth, store, sessions, thumbs, audit, now = () => Date.now(), autolockMin, rescan }) {
    let effectiveAutolock = autolockMin;
    const noStore = (_req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); };
    const bad = (res, status, error, extra = {}) => res.status(status).json({ error, ...extra });
    const email = (req) => (req.login && req.login.email) || '';
    const tokenOf = (req) => req.get('x-vault-token') || '';
    const num = (v) => (/^\d+$/.test(String(v)) ? Number(v) : null);
    const idsList = (v) => (Array.isArray(v) ? [...new Set(v.map(num).filter(Boolean))].slice(0, 500) : []);

    function unlocked(req, res, next) {
        const s = sessions.check(tokenOf(req), email(req));
        if (!s) return bad(res, 401, 'vault_locked');
        req.vault = s;
        next();
    }
    const guard = [noStore, auth.requireAdmin];
    const open = [...guard, unlocked];

    // lockout after MAX_FAILS wrong passcodes, kept in the database so a restart does not reset it
    function lockedFor() {
        const c = store.config();
        return c.locked_until && c.locked_until > now() ? Math.ceil((c.locked_until - now()) / 1000) : 0;
    }
    function verify(code) {
        const c = store.config();
        if (S.checkPasscode(code, c.passcode_hash)) {
            store.setFails(0, null);
            return { ok: true };
        }
        const fails = c.fail_count + 1;
        const lock = fails >= S.MAX_FAILS;
        store.setFails(lock ? 0 : fails, lock ? now() + S.LOCK_MS : null);
        return lock ? { ok: false, status: 429, body: { retryAfterSec: S.LOCK_MS / 1000 }, error: 'locked' }
            : { ok: false, status: 401, body: { remaining: S.MAX_FAILS - fails }, error: 'bad_passcode' };
    }

    function browseOpts(req) {
        const folderRaw = typeof req.query.folder === 'string' ? req.query.folder : '';
        const folder = normalizeRelFolder(folderRaw);
        if (folder === null) return null;
        const search = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 80) : '';
        const recursive = req.query.recursive === '1' || req.query.recursive === 'true';
        const scope = req.query.scope === 'folder' ? 'folder' : 'all';
        const sort = typeof req.query.sort === 'string' ? req.query.sort : 'date';
        const dir = (req.query.dir === 'asc' || req.query.dir === 'desc') ? req.query.dir : undefined;
        const status = typeof req.query.status === 'string' ? req.query.status : 'all';
        const playable = typeof req.query.playable === 'string' ? req.query.playable : 'all';
        const ext = typeof req.query.ext === 'string' ? req.query.ext : '';
        const duration = typeof req.query.duration === 'string' ? req.query.duration : 'all';
        const resolution = typeof req.query.resolution === 'string' ? req.query.resolution : 'all';
        return { folder, recursive, search, scope, sort, dir, status, playable, ext, duration, resolution };
    }

    function deleteOneFile(id) {
        const row = store.get(id);
        if (!row) return { ok: false, error: 'not_found' };
        const file = resolveInside(store.root, row.rel_path);
        if (file) {
            try {
                fs.unlinkSync(file);
            } catch (_) {
                return { ok: false, error: 'delete_failed' };
            }
            for (const side of sidecarsFor(store.root, file)) {
                try { fs.unlinkSync(side); } catch (_) { /* not there */ }
            }
        }
        store.remove(row.id);
        thumbs.remove(row.id);
        return { ok: true };
    }

    app.get('/api/vault/status', guard, (req, res) => {
        const c = store.config();
        const s = sessions.check(tokenOf(req), email(req));
        const out = {
            configured: !!c.passcode_hash, numeric: !!c.numeric, unlocked: !!s, lockedForSec: lockedFor(),
            online: store.online(), autolockMin: c.autolock_min || effectiveAutolock, marker: store.MARKER,
        };
        if (s) Object.assign(out, store.counts(), { scan: store.status });
        res.json(out);
    });

    // first passcode, or a new one (needs the current passcode)
    app.post('/api/vault/setup', guard, (req, res) => {
        const b = req.body || {};
        const c = store.config();
        if (c.passcode_hash) {
            const wait = lockedFor();
            if (wait) return bad(res, 429, 'locked', { retryAfterSec: wait });
            const v = verify(b.currentPasscode);
            if (!v.ok) return bad(res, v.status, v.error, v.body);
        }
        const problem = S.passcodeProblem(b.passcode);
        if (problem) return bad(res, 400, problem);
        store.setPasscode(S.hashPasscode(b.passcode), S.isNumeric(b.passcode));
        sessions.closeAll(); // a new passcode locks every other open session
        audit(email(req), null, c.passcode_hash ? 'vault.passcode_change' : 'vault.passcode_set', null);
        const opened = sessions.open(email(req));
        rescan();
        res.json({ ...opened, numeric: S.isNumeric(b.passcode) });
    });

    app.post('/api/vault/unlock', guard, (req, res) => {
        const c = store.config();
        if (!c.passcode_hash) return bad(res, 409, 'not_configured');
        const wait = lockedFor();
        if (wait) return bad(res, 429, 'locked', { retryAfterSec: wait });
        const v = verify((req.body || {}).passcode);
        if (!v.ok) {
            audit(email(req), null, 'vault.unlock_failed', null);
            return bad(res, v.status, v.error, v.body);
        }
        audit(email(req), null, 'vault.unlock', null);
        const opened = sessions.open(email(req));
        rescan({ ifOlderThanMs: 10 * 60 * 1000 });
        res.json(opened);
    });

    app.post('/api/vault/lock', guard, (req, res) => {
        const s = sessions.check(tokenOf(req), email(req));
        if (s) sessions.close(s.id);
        res.json({ locked: true });
    });

    app.post('/api/vault/settings', open, (req, res) => {
        const b = req.body || {};
        const min = Number(b.autolockMin);
        if (!Number.isInteger(min) || min < 1 || min > 240) return bad(res, 400, 'bad_autolock');
        store.setAutolockMin(min);
        effectiveAutolock = min;
        sessions.setIdleMs(min * 60 * 1000);
        audit(email(req), null, 'vault.settings', null);
        res.json({ autolockMin: min });
    });

    // one folder level (or recursive flat view): sub-folders, filtered/sorted videos, totals and available extensions
    app.get('/api/vault/browse', open, (req, res) => {
        const opts = browseOpts(req);
        if (!opts) return bad(res, 400, 'bad_folder');
        const result = store.browse({ ...opts, limit: req.query.limit, offset: req.query.offset });
        const showFolders = !opts.search && !opts.recursive;
        res.json({
            folder: opts.folder,
            recursive: opts.recursive,
            search: opts.search,
            scope: opts.scope,
            sort: opts.sort,
            dir: opts.dir,
            folders: showFolders ? store.folders(opts.folder, { sort: opts.sort, dir: opts.dir }) : [],
            ...result,
            online: store.online(),
            scan: store.status,
        });
    });

    // full matching queue (ordered or shuffled) for Play All / Shuffle Play
    app.get('/api/vault/queue', open, (req, res) => {
        const opts = browseOpts(req);
        if (!opts) return bad(res, 400, 'bad_folder');
        const shuffle = req.query.shuffle === '1' || req.query.shuffle === 'true';
        const result = store.browse({ ...opts, sort: shuffle ? 'date' : opts.sort, limit: Math.min(Math.max(1, Number(req.query.limit) || 5000), 5000), offset: 0 });
        const items = result.files.map((f) => ({
            id: f.id,
            name: f.name,
            folder: f.folder,
            durationMs: f.durationMs,
            size: f.size,
            mtime: f.mtime,
            webPlayable: f.webPlayable,
            watched: f.watched,
            positionMs: f.positionMs,
        }));
        if (shuffle) shuffleInPlace(items);
        res.json({ items, total: items.length });
    });

    app.get('/api/vault/folders', open, (_req, res) => {
        res.json({ folders: store.allFolders() });
    });

    app.post('/api/vault/folders', open, (req, res) => {
        if (!store.online()) return bad(res, 503, 'drive_offline');
        const b = req.body || {};
        const parent = normalizeRelFolder(b.parent || '');
        const name = typeof b.name === 'string' ? b.name.trim() : '';
        if (parent === null) return bad(res, 400, 'bad_folder');
        if (!isSafeName(name)) return bad(res, 400, 'bad_name');
        const parentAbs = resolveDirInside(store.root, parent);
        if (!parentAbs) return bad(res, 404, 'folder_not_found');
        const target = path.join(parentAbs, name);
        if (fs.existsSync(target)) return bad(res, 409, 'already_exists');
        try {
            fs.mkdirSync(target);
        } catch (_) {
            return bad(res, 500, 'create_failed');
        }
        const relPath = parent ? `${parent}/${name}` : name;
        audit(email(req), null, 'vault.folder_create', null);
        res.status(201).json({ path: relPath, name });
    });

    app.patch('/api/vault/folders', open, (req, res) => {
        if (!store.online()) return bad(res, 503, 'drive_offline');
        const b = req.body || {};
        const folder = normalizeRelFolder(b.folder);
        const name = typeof b.name === 'string' ? b.name.trim() : '';
        if (!folder) return bad(res, 400, 'bad_folder');
        if (!isSafeName(name)) return bad(res, 400, 'bad_name');
        const srcAbs = resolveDirInside(store.root, folder);
        if (!srcAbs) return bad(res, 404, 'folder_not_found');
        const parent = folder.includes('/') ? folder.slice(0, folder.lastIndexOf('/')) : '';
        const newFolder = parent ? `${parent}/${name}` : name;
        if (newFolder === folder) return res.json({ path: newFolder, name });
        const destAbs = path.join(path.dirname(srcAbs), name);
        if (fs.existsSync(destAbs)) return bad(res, 409, 'already_exists');
        try {
            fs.renameSync(srcAbs, destAbs);
            store.renameFolder(folder, newFolder);
        } catch (_) {
            return bad(res, 500, 'rename_failed');
        }
        audit(email(req), null, 'vault.folder_rename', null);
        res.json({ path: newFolder, name });
    });

    app.delete('/api/vault/folders', open, (req, res) => {
        if (!store.online()) return bad(res, 503, 'drive_offline');
        const rawFolder = (req.body && req.body.folder) || req.query.folder;
        const folder = normalizeRelFolder(rawFolder);
        if (!folder) return bad(res, 400, 'bad_folder');
        const dirAbs = resolveDirInside(store.root, folder);
        if (!dirAbs) return bad(res, 404, 'folder_not_found');
        try {
            const entries = fs.readdirSync(dirAbs);
            if (entries.some((e) => e !== '.DS_Store')) return bad(res, 409, 'folder_not_empty');
            if (entries.includes('.DS_Store')) {
                try { fs.unlinkSync(path.join(dirAbs, '.DS_Store')); } catch (_) { /* ignore */ }
            }
            fs.rmdirSync(dirAbs);
        } catch (_) {
            return bad(res, 500, 'delete_failed');
        }
        audit(email(req), null, 'vault.folder_delete', null);
        res.json({ success: true });
    });

    app.get('/api/vault/files/:id/info', open, asyncRoute(async (req, res) => {
        const id = num(req.params.id);
        const row = id ? store.get(id) : null;
        if (!row) return bad(res, 404, 'not_found');
        if (!row.media_probed && store.online()) {
            const updated = await thumbs.probe(id);
            return res.json({ file: updated || store.getShaped(id) });
        }
        return res.json({ file: store.getShaped(id) });
    }));

    app.patch('/api/vault/files/:id', open, (req, res) => {
        if (!store.online()) return bad(res, 503, 'drive_offline');
        const id = num(req.params.id);
        const row = id ? store.get(id) : null;
        if (!row) return bad(res, 404, 'not_found');
        const rawName = typeof (req.body && req.body.name) === 'string' ? req.body.name.trim() : '';
        if (!isSafeName(rawName)) return bad(res, 400, 'bad_name');
        const origExt = path.extname(row.name);
        const finalName = Object.prototype.hasOwnProperty.call(VIDEO, extOf(rawName)) ? rawName : `${rawName}${origExt}`;
        if (!isSafeName(finalName)) return bad(res, 400, 'bad_name');
        if (finalName === row.name) return res.json({ file: store.getShaped(row.id) });
        const src = resolveInside(store.root, row.rel_path);
        if (!src) return bad(res, 404, 'not_found');
        const dirAbs = path.dirname(src);
        const mv = moveFileWithSidecars(store.root, src, dirAbs, finalName);
        if (!mv.ok) return bad(res, mv.error === 'already_exists' ? 409 : 500, mv.error);
        const newRel = row.folder ? `${row.folder}/${finalName}` : finalName;
        store.renameFile(row.id, newRel, finalName);
        audit(email(req), null, 'vault.rename', null);
        res.json({ file: store.getShaped(row.id) });
    });

    app.post('/api/vault/files/move', open, (req, res) => {
        if (!store.online()) return bad(res, 503, 'drive_offline');
        const b = req.body || {};
        const ids = idsList(b.ids);
        const targetFolder = normalizeRelFolder(b.targetFolder ?? '');
        if (!ids.length) return bad(res, 400, 'bad_ids');
        if (targetFolder === null) return bad(res, 400, 'bad_folder');
        const destDir = resolveDirInside(store.root, targetFolder);
        if (!destDir) return bad(res, 404, 'folder_not_found');

        let moved = 0;
        const failed = [];
        for (const id of ids) {
            const row = store.get(id);
            if (!row) { failed.push({ id, error: 'not_found' }); continue; }
            if (row.folder === targetFolder) { moved += 1; continue; }
            const src = resolveInside(store.root, row.rel_path);
            if (!src) { failed.push({ id, error: 'not_found' }); continue; }
            const mv = moveFileWithSidecars(store.root, src, destDir, row.name);
            if (!mv.ok) { failed.push({ id, error: mv.error }); continue; }
            const newRel = targetFolder ? `${targetFolder}/${row.name}` : row.name;
            store.moveFile(row.id, newRel, targetFolder);
            moved += 1;
        }
        audit(email(req), null, 'vault.move', null);
        res.json({ moved, failed });
    });

    app.post('/api/vault/files/watched', open, (req, res) => {
        const b = req.body || {};
        const ids = idsList(b.ids);
        if (!ids.length) return bad(res, 400, 'bad_ids');
        const watched = !!b.watched;
        let updated = 0;
        for (const id of ids) {
            if (!store.get(id)) continue;
            store.setWatched(id, watched);
            store.clearProgress(id);
            updated += 1;
        }
        audit(email(req), null, 'vault.watched', null);
        res.json({ updated, watched });
    });

    app.post('/api/vault/files/delete', open, (req, res) => {
        if (!store.online()) return bad(res, 503, 'drive_offline');
        const ids = idsList((req.body || {}).ids);
        if (!ids.length) return bad(res, 400, 'bad_ids');
        let deleted = 0;
        const failed = [];
        for (const id of ids) {
            const r = deleteOneFile(id);
            if (r.ok) deleted += 1;
            else failed.push({ id, error: r.error });
        }
        audit(email(req), null, 'vault.delete', null);
        res.json({ deleted, failed });
    });

    app.post('/api/vault/files/:id/rethumb', open, asyncRoute(async (req, res) => {
        if (!store.online()) return bad(res, 503, 'drive_offline');
        const id = num(req.params.id);
        if (!id || !store.get(id)) return bad(res, 404, 'not_found');
        const rawAt = req.body && req.body.atSec;
        const atSec = rawAt !== undefined && rawAt !== null && rawAt !== '' ? Number(rawAt) : null;
        if (atSec !== null && (!Number.isFinite(atSec) || atSec < 0)) return bad(res, 400, 'bad_timestamp');
        const file = await thumbs.ensure(id, { force: true, atSec });
        res.json({ ok: !!file, file: store.getShaped(id) });
    }));

    app.post('/api/vault/thumbs/retry', open, (_req, res) => {
        const queued = store.resetFailedThumbs();
        thumbs.fill();
        res.json({ queued });
    });

    app.get('/api/vault/thumb/:id', open, asyncRoute(async (req, res) => {
        const id = num(req.params.id);
        if (!id) return bad(res, 404, 'not_found');
        const file = await thumbs.ensure(id);
        if (!file) return bad(res, 404, 'no_thumbnail');
        return sendFile(req, res, file, 'image/jpeg');
    }));

    // a signed stream URL for the player (and mpv); it dies with the unlock session
    app.get('/api/vault/link/:id', open, (req, res) => {
        const row = store.get(num(req.params.id));
        if (!row) return bad(res, 404, 'not_found');
        const g = sessions.grant(req.vault.id, row.id, email(req));
        res.json({
            url: `/api/vault/stream/${row.id}?g=${encodeURIComponent(g)}&cinema_private=1`,
            webPlayable: webPlayable(row.name),
            progress: store.progress(row.id),
        });
    });

    app.get('/api/vault/stream/:id', noStore, (req, res) => {
        const id = num(req.params.id);
        if (!id || !sessions.checkGrant(req.query.g, id, email(req))) return bad(res, 401, 'vault_locked');
        const row = store.get(id);
        const file = row ? resolveInside(store.root, row.rel_path) : null;
        if (!file) return bad(res, 404, 'not_found');
        if (typeof req.setTimeout === 'function') req.setTimeout(0);
        if (typeof res.setTimeout === 'function') res.setTimeout(0);
        return sendFile(req, res, file, VIDEO[extOf(row.name)]);
    });

    // private resume points: the player reports with the grant from its URL (it has no vault token after a reload)
    app.get('/api/vault/progress/:id', noStore, (req, res) => {
        const id = num(req.params.id);
        if (!id || !sessions.checkGrant(req.query.g, id, email(req))) return bad(res, 401, 'vault_locked');
        res.json({ progress: store.progress(id) });
    });
    app.post('/api/vault/progress/:id', noStore, (req, res) => {
        const id = num(req.params.id);
        const b = req.body || {};
        if (!id || !sessions.checkGrant(b.g, id, email(req))) return bad(res, 401, 'vault_locked');
        const row = store.get(id);
        if (!row) return bad(res, 404, 'not_found');
        const pos = Number(b.positionMs);
        const dur = Number(b.durationMs);
        if (!Number.isFinite(pos) || pos < 0) return bad(res, 400, 'bad_position');
        // finished (or nearly): start from the beginning next time and mark watched
        const done = Number.isFinite(dur) && dur > 0 && pos >= dur * 0.95;
        store.setProgress(id, done ? 0 : pos, Number.isFinite(dur) ? dur : null);
        if (done) {
            const recentlyMarked = row.watched_at && (now() - Date.parse(row.watched_at)) < 60 * 1000;
            if (!recentlyMarked) store.markFinished(id);
        }
        res.json({ ok: true, done });
    });

    app.delete('/api/vault/files/:id', open, (req, res) => {
        if (!store.online()) return bad(res, 503, 'drive_offline');
        const id = num(req.params.id);
        const r = id ? deleteOneFile(id) : { ok: false, error: 'not_found' };
        if (!r.ok) return bad(res, r.error === 'not_found' ? 404 : 500, r.error);
        audit(email(req), null, 'vault.delete', null); // no names in the activity log
        res.json({ success: true });
    });

    app.post('/api/vault/rescan', open, (_req, res) => {
        rescan();
        res.status(202).json({ running: true });
    });
}

module.exports = { registerRoutes };
