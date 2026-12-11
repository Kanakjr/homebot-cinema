'use strict';
// The Locked folder's own index and settings (plugin tables). Its files never enter the core library tables, so no core
// route (library, search, calendar, copilot, admin overview) can list them.

const fs = require('fs');
const path = require('path');
const { VIDEO, WEB_PLAYABLE, isVideo, extOf, webPlayable, MIN_BYTES, normalizeRelFolder, resolveDirInside } = require('./media');

const MARKER = '.cinema-root';
const MAX_SEARCH = 300;
const COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const escLike = (s) => String(s).replace(/[\\%_]/g, (m) => `\\${m}`);

const MIGRATIONS = [
    `
    CREATE TABLE vault_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        passcode_hash TEXT,
        numeric INTEGER NOT NULL DEFAULT 0,
        fail_count INTEGER NOT NULL DEFAULT 0,
        locked_until INTEGER,
        updated_at TEXT
    );
    INSERT INTO vault_config (id) VALUES (1);
    CREATE TABLE vault_files (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        rel_path TEXT NOT NULL UNIQUE,
        folder TEXT NOT NULL,
        name TEXT NOT NULL,
        size INTEGER NOT NULL,
        mtime INTEGER NOT NULL,
        duration_ms INTEGER,
        thumb_state INTEGER NOT NULL DEFAULT 0,
        added_at TEXT NOT NULL
    );
    CREATE INDEX vault_files_folder ON vault_files(folder);
    CREATE TABLE vault_progress (
        file_id INTEGER PRIMARY KEY,
        position_ms INTEGER NOT NULL,
        duration_ms INTEGER,
        updated_at TEXT NOT NULL
    );
    `,
    `
    ALTER TABLE vault_files ADD COLUMN watched INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE vault_files ADD COLUMN watched_at TEXT;
    ALTER TABLE vault_files ADD COLUMN play_count INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE vault_files ADD COLUMN width INTEGER;
    ALTER TABLE vault_files ADD COLUMN height INTEGER;
    ALTER TABLE vault_files ADD COLUMN vcodec TEXT;
    ALTER TABLE vault_files ADD COLUMN acodec TEXT;
    ALTER TABLE vault_files ADD COLUMN fps REAL;
    ALTER TABLE vault_files ADD COLUMN bitrate INTEGER;
    ALTER TABLE vault_files ADD COLUMN media_probed INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE vault_config ADD COLUMN autolock_min INTEGER;
    `,
];

const SORT_DEFAULT_DIR = {
    date: 'desc',
    added: 'desc',
    watched: 'desc',
    name: 'asc',
    size: 'desc',
    length: 'desc',
    count: 'desc',
    random: 'desc',
};

function orderClause(sort, dir) {
    const key = Object.prototype.hasOwnProperty.call(SORT_DEFAULT_DIR, sort) ? sort : 'date';
    if (key === 'random') return 'RANDOM()';
    const d = (dir === 'asc' || dir === 'desc') ? dir.toUpperCase() : SORT_DEFAULT_DIR[key].toUpperCase();
    switch (key) {
        case 'added': return `vf.added_at ${d}, vf.mtime DESC`;
        case 'watched': return `COALESCE(vf.watched_at, vp.updated_at, '') ${d}, vf.mtime DESC`;
        case 'name': return `vf.name COLLATE NOCASE ${d}, vf.mtime DESC`;
        case 'size': return `vf.size ${d}, vf.name COLLATE NOCASE ASC`;
        case 'length': return `CASE WHEN vf.duration_ms IS NULL THEN 1 ELSE 0 END ASC, COALESCE(vf.duration_ms, 0) ${d}, vf.name COLLATE NOCASE ASC`;
        case 'date':
        default: return `vf.mtime ${d}, vf.name COLLATE NOCASE ASC`;
    }
}

const shapeFile = (r, progress) => {
    const pos = progress ? progress.position_ms : (r.position_ms ?? null);
    return {
        id: r.id,
        name: r.name,
        folder: r.folder,
        size: r.size,
        mtime: r.mtime,
        addedAt: r.added_at,
        durationMs: r.duration_ms,
        thumb: r.thumb_state >= 0,
        thumbFailed: r.thumb_state < 0,
        positionMs: pos,
        watched: !!r.watched,
        watchedAt: r.watched_at || null,
        playCount: r.play_count || 0,
        width: r.width || null,
        height: r.height || null,
        vcodec: r.vcodec || null,
        acodec: r.acodec || null,
        fps: r.fps || null,
        bitrate: r.bitrate || null,
        mediaProbed: !!r.media_probed,
        webPlayable: webPlayable(r.name),
        ext: extOf(r.name),
    };
};

function createStore({ raw, root, now = () => Date.now() }) {
    const q = {
        config: raw.prepare('SELECT * FROM vault_config WHERE id = 1'),
        setPasscode: raw.prepare('UPDATE vault_config SET passcode_hash = ?, numeric = ?, fail_count = 0, locked_until = NULL, updated_at = ? WHERE id = 1'),
        setFails: raw.prepare('UPDATE vault_config SET fail_count = ?, locked_until = ? WHERE id = 1'),
        setAutolock: raw.prepare('UPDATE vault_config SET autolock_min = ?, updated_at = ? WHERE id = 1'),
        upsert: raw.prepare(`INSERT INTO vault_files (rel_path, folder, name, size, mtime, added_at) VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(rel_path) DO UPDATE SET
                thumb_state = CASE WHEN vault_files.size != excluded.size OR vault_files.mtime != excluded.mtime THEN 0 ELSE vault_files.thumb_state END,
                duration_ms = CASE WHEN vault_files.size != excluded.size OR vault_files.mtime != excluded.mtime THEN NULL ELSE vault_files.duration_ms END,
                media_probed = CASE WHEN vault_files.size != excluded.size OR vault_files.mtime != excluded.mtime THEN 0 ELSE vault_files.media_probed END,
                size = excluded.size, mtime = excluded.mtime`),
        get: raw.prepare('SELECT vf.*, vp.position_ms FROM vault_files vf LEFT JOIN vault_progress vp ON vp.file_id = vf.id WHERE vf.id = ?'),
        allPaths: raw.prepare('SELECT id, rel_path FROM vault_files'),
        del: raw.prepare('DELETE FROM vault_files WHERE id = ?'),
        delProgress: raw.prepare('DELETE FROM vault_progress WHERE file_id = ?'),
        folders: raw.prepare(`SELECT folder, COUNT(*) n, COALESCE(SUM(size), 0) bytes,
            COALESCE(SUM(duration_ms), 0) duration_ms,
            SUM(CASE WHEN watched = 1 THEN 1 ELSE 0 END) watched_n,
            MAX(mtime) latest FROM vault_files GROUP BY folder`),
        cover: raw.prepare('SELECT id FROM vault_files WHERE folder = ? OR folder LIKE ? ESCAPE \'\\\' ORDER BY thumb_state DESC, mtime DESC LIMIT 1'),
        progress: raw.prepare('SELECT * FROM vault_progress WHERE file_id = ?'),
        setProgress: raw.prepare(`INSERT INTO vault_progress (file_id, position_ms, duration_ms, updated_at) VALUES (?, ?, ?, ?)
            ON CONFLICT(file_id) DO UPDATE SET position_ms = excluded.position_ms, duration_ms = excluded.duration_ms, updated_at = excluded.updated_at`),
        setThumb: raw.prepare('UPDATE vault_files SET thumb_state = ?, duration_ms = COALESCE(?, duration_ms) WHERE id = ?'),
        resetFailedThumbs: raw.prepare('UPDATE vault_files SET thumb_state = 0 WHERE thumb_state = -1'),
        setMediaInfo: raw.prepare(`UPDATE vault_files SET
            duration_ms = COALESCE(?, duration_ms),
            width = COALESCE(?, width),
            height = COALESCE(?, height),
            vcodec = COALESCE(?, vcodec),
            acodec = COALESCE(?, acodec),
            fps = COALESCE(?, fps),
            bitrate = COALESCE(?, bitrate),
            media_probed = 1
            WHERE id = ?`),
        setWatched: raw.prepare('UPDATE vault_files SET watched = ?, watched_at = ? WHERE id = ?'),
        markFinished: raw.prepare('UPDATE vault_files SET watched = 1, watched_at = ?, play_count = play_count + 1 WHERE id = ?'),
        renameFile: raw.prepare('UPDATE vault_files SET rel_path = ?, name = ? WHERE id = ?'),
        moveFile: raw.prepare('UPDATE vault_files SET rel_path = ?, folder = ? WHERE id = ?'),
        subtreeFiles: raw.prepare('SELECT id, rel_path, folder, name FROM vault_files WHERE folder = ? OR folder LIKE ? ESCAPE \'\\\''),
        pendingThumbs: raw.prepare('SELECT * FROM vault_files WHERE thumb_state = 0 ORDER BY mtime DESC LIMIT ?'),
        counts: raw.prepare(`SELECT COUNT(*) files, COALESCE(SUM(vf.size), 0) bytes,
            COALESCE(SUM(vf.duration_ms), 0) durationMs,
            SUM(CASE WHEN vf.watched = 1 THEN 1 ELSE 0 END) watched,
            SUM(CASE WHEN vf.watched = 0 AND COALESCE(vp.position_ms, 0) >= 30000 THEN 1 ELSE 0 END) inProgress,
            SUM(CASE WHEN vf.thumb_state < 0 THEN 1 ELSE 0 END) failedThumbs
            FROM vault_files vf LEFT JOIN vault_progress vp ON vp.file_id = vf.id`),
    };
    const status = { running: false, finishedAt: null, files: 0, added: 0, removed: 0, error: null, online: null };

    /** Online = the folder can be listed AND holds the marker (an empty, unmounted mount point is never "everything deleted"). */
    function online() {
        try {
            fs.readdirSync(root);
            return fs.existsSync(path.join(root, MARKER));
        } catch (_) {
            return false;
        }
    }

    function walk(errors) {
        const found = [];
        const stack = [''];
        while (stack.length) {
            const rel = stack.pop();
            let entries;
            try {
                entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
            } catch (_) {
                errors.push(rel);
                continue;
            }
            for (const e of entries) {
                if (e.name.startsWith('.')) continue; // hidden files, macOS "._" resource forks, the marker
                const childRel = rel ? `${rel}/${e.name}` : e.name;
                if (e.isDirectory()) { stack.push(childRel); continue; }
                if (!e.isFile() || !isVideo(e.name)) continue;
                let st;
                try {
                    st = fs.statSync(path.join(root, childRel));
                } catch (_) {
                    continue;
                }
                if (st.size < MIN_BYTES) continue;
                found.push({ rel: childRel, folder: rel, name: e.name, size: st.size, mtime: Math.floor(st.mtimeMs) });
            }
        }
        return found;
    }

    /** Re-reads the folder. Rows of files that are gone are dropped only after a clean walk of an online folder. */
    function scan() {
        if (status.running) return status;
        Object.assign(status, { running: true, error: null });
        try {
            status.online = online();
            if (!status.online) return status;
            const errors = [];
            const files = walk(errors);
            const before = new Map(q.allPaths.all().map((r) => [r.rel_path, r.id]));
            const iso = new Date(now()).toISOString();
            const seen = new Set();
            let added = 0;
            let removed = 0;
            raw.exec('BEGIN');
            try {
                for (const f of files) {
                    if (!before.has(f.rel)) added += 1;
                    q.upsert.run(f.rel, f.folder, f.name, f.size, f.mtime, iso);
                    seen.add(f.rel);
                }
                if (!errors.length) {
                    for (const [rel, id] of before) {
                        if (seen.has(rel)) continue;
                        q.del.run(id);
                        q.delProgress.run(id);
                        removed += 1;
                    }
                }
                raw.exec('COMMIT');
            } catch (e) {
                raw.exec('ROLLBACK');
                throw e;
            }
            Object.assign(status, { files: files.length, added, removed, walkErrors: errors.length });
        } catch (e) {
            status.error = e.message;
        } finally {
            status.running = false;
            status.finishedAt = new Date(now()).toISOString();
        }
        return status;
    }

    /** Direct sub-folders of `parent` ('' = top): name, path, counts, bytes, duration, unwatched, latest, cover file. */
    function folders(parent = '', { sort = 'name', dir } = {}) {
        const normParent = normalizeRelFolder(parent);
        if (normParent === null) return [];
        const prefix = normParent ? `${normParent}/` : '';
        const children = new Map();
        const ensure = (name) => {
            const existing = children.get(name);
            if (existing) return existing;
            const c = { name, path: prefix + name, count: 0, unwatched: 0, bytes: 0, durationMs: 0, latest: 0 };
            children.set(name, c);
            return c;
        };

        for (const r of q.folders.all()) {
            if (r.folder === normParent || (normParent && !r.folder.startsWith(prefix))) continue;
            const rest = r.folder.slice(prefix.length);
            if (!rest) continue;
            const name = rest.split('/')[0];
            const c = ensure(name);
            c.count += r.n;
            c.unwatched += Math.max(0, r.n - (r.watched_n || 0));
            c.bytes += r.bytes || 0;
            c.durationMs += r.duration_ms || 0;
            c.latest = Math.max(c.latest, r.latest || 0);
        }

        // Also include empty non-hidden subdirectories on disk when online so newly created folders show up right away
        if (online()) {
            const dirOnDisk = resolveDirInside(root, normParent);
            if (dirOnDisk) {
                try {
                    for (const e of fs.readdirSync(dirOnDisk, { withFileTypes: true })) {
                        if (!e.name.startsWith('.') && e.isDirectory()) ensure(e.name);
                    }
                } catch (_) { /* ignore unreadable */ }
            }
        }

        const folderDir = (dir === 'asc' || dir === 'desc') ? dir : (SORT_DEFAULT_DIR[sort] || 'asc');
        const sign = folderDir === 'desc' ? -1 : 1;
        const cmp = (a, b) => {
            if (sort === 'date' || sort === 'added' || sort === 'watched') {
                return sign * (a.latest - b.latest) || COLLATOR.compare(a.name, b.name);
            }
            if (sort === 'size') return sign * (a.bytes - b.bytes) || COLLATOR.compare(a.name, b.name);
            if (sort === 'count') return sign * (a.count - b.count) || COLLATOR.compare(a.name, b.name);
            if (sort === 'length') return sign * (a.durationMs - b.durationMs) || COLLATOR.compare(a.name, b.name);
            return (sort === 'name' ? sign : 1) * COLLATOR.compare(a.name, b.name);
        };

        return [...children.values()]
            .sort(cmp)
            .map((c) => {
                const cover = q.cover.get(c.path, `${escLike(c.path)}/%`);
                return { ...c, coverId: cover ? cover.id : null };
            });
    }

    /** All folders in the vault (discovered on disk when online + DB folders), for the Move picker. */
    function allFolders() {
        const counts = new Map();
        for (const r of q.folders.all()) counts.set(r.folder, r.n);
        const dirs = new Set(['', ...counts.keys()]);
        if (online()) {
            const stack = [''];
            while (stack.length) {
                const rel = stack.pop();
                const abs = resolveDirInside(root, rel);
                if (!abs) continue;
                let entries;
                try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch (_) { continue; }
                for (const e of entries) {
                    if (e.name.startsWith('.') || !e.isDirectory()) continue;
                    const child = rel ? `${rel}/${e.name}` : e.name;
                    dirs.add(child);
                    stack.push(child);
                }
            }
        }
        return [...dirs]
            .sort((a, b) => (a === '' ? -1 : b === '' ? 1 : COLLATOR.compare(a, b)))
            .map((p) => ({ path: p, name: p ? p.split('/').pop() : 'Locked folder', count: counts.get(p) || 0 }));
    }

    function buildFilterSql({ folder = '', recursive = false, search = '', scope = 'all', status = 'all', playable = 'all', ext = '', duration = 'all', resolution = 'all' } = {}, { skipExt = false } = {}) {
        const clauses = [];
        const params = [];
        const normFolder = normalizeRelFolder(folder);
        const searchTerm = typeof search === 'string' ? search.trim() : '';

        if (searchTerm) {
            const pat = `%${escLike(searchTerm)}%`;
            if (scope === 'folder') {
                if (normFolder) {
                    clauses.push('(vf.folder = ? OR vf.folder LIKE ? ESCAPE \'\\\')');
                    params.push(normFolder, `${escLike(normFolder)}/%`);
                }
                clauses.push('vf.name LIKE ? ESCAPE \'\\\'');
                params.push(pat);
            } else {
                clauses.push('(vf.name LIKE ? ESCAPE \'\\\' OR vf.folder LIKE ? ESCAPE \'\\\')');
                params.push(pat, pat);
            }
        } else if (recursive) {
            if (normFolder) {
                clauses.push('(vf.folder = ? OR vf.folder LIKE ? ESCAPE \'\\\')');
                params.push(normFolder, `${escLike(normFolder)}/%`);
            }
        } else {
            clauses.push('vf.folder = ?');
            params.push(normFolder || '');
        }

        if (status === 'unwatched') clauses.push('vf.watched = 0 AND COALESCE(vp.position_ms, 0) < 30000');
        else if (status === 'in_progress') clauses.push('vf.watched = 0 AND COALESCE(vp.position_ms, 0) >= 30000');
        else if (status === 'watched') clauses.push('vf.watched = 1');

        const webExts = [...WEB_PLAYABLE];
        if (playable === 'web') {
            clauses.push(`(${webExts.map(() => 'LOWER(vf.name) LIKE ? ESCAPE \'\\\'').join(' OR ')})`);
            webExts.forEach((e) => params.push(`%.${e}`));
        } else if (playable === 'desktop') {
            clauses.push(`NOT (${webExts.map(() => 'LOWER(vf.name) LIKE ? ESCAPE \'\\\'').join(' OR ')})`);
            webExts.forEach((e) => params.push(`%.${e}`));
        }

        if (!skipExt && ext) {
            const wanted = String(ext).split(',').map((s) => s.trim().toLowerCase()).filter((s) => Object.prototype.hasOwnProperty.call(VIDEO, s));
            if (wanted.length) {
                clauses.push(`(${wanted.map(() => 'LOWER(vf.name) LIKE ? ESCAPE \'\\\'').join(' OR ')})`);
                wanted.forEach((e) => params.push(`%.${e}`));
            }
        }

        if (duration === 'short') clauses.push('vf.duration_ms IS NOT NULL AND vf.duration_ms < 300000');
        else if (duration === 'medium') clauses.push('vf.duration_ms >= 300000 AND vf.duration_ms <= 1800000');
        else if (duration === 'long') clauses.push('vf.duration_ms > 1800000');
        else if (duration === 'unknown') clauses.push('vf.duration_ms IS NULL');

        if (resolution === '4k') clauses.push('vf.height >= 2000');
        else if (resolution === 'hd') clauses.push('vf.height >= 700 AND vf.height < 2000');
        else if (resolution === 'sd') clauses.push('vf.height > 0 AND vf.height < 700');

        const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
        return { where, params };
    }

    function browse(opts = {}) {
        const { sort = 'date', dir, limit = 500, offset = 0, search = '' } = opts;
        const order = orderClause(sort, dir);
        const cap = search ? MAX_SEARCH : 5000;
        const lim = Math.min(Math.max(1, Number(limit) || 500), cap);
        const off = Math.max(0, Number(offset) || 0);
        const { where, params } = buildFilterSql(opts);
        const from = 'FROM vault_files vf LEFT JOIN vault_progress vp ON vp.file_id = vf.id';

        const rows = raw.prepare(`SELECT vf.*, vp.position_ms ${from} ${where} ORDER BY ${order} LIMIT ? OFFSET ?`).all(...params, lim, off);
        const totals = raw.prepare(`SELECT COUNT(*) total, COALESCE(SUM(vf.size), 0) totalBytes, COALESCE(SUM(vf.duration_ms), 0) totalDurationMs ${from} ${where}`).get(...params);

        const extScope = buildFilterSql(opts, { skipExt: true });
        const extNames = raw.prepare(`SELECT vf.name ${from} ${extScope.where}`).all(...extScope.params);
        const extSet = new Set();
        for (const r of extNames) {
            const e = extOf(r.name);
            if (e) extSet.add(e);
        }

        return {
            files: rows.map((r) => shapeFile(r)),
            total: totals ? totals.total : rows.length,
            totalBytes: totals ? totals.totalBytes : 0,
            totalDurationMs: totals ? totals.totalDurationMs : 0,
            extensions: [...extSet].sort(),
        };
    }

    function files(opts = {}) {
        return browse(opts).files;
    }

    function renameFolder(oldFolder, newFolder) {
        const esc = escLike(oldFolder);
        const rows = q.subtreeFiles.all(oldFolder, `${esc}/%`);
        raw.exec('BEGIN');
        try {
            for (const r of rows) {
                const folder = newFolder + r.folder.slice(oldFolder.length);
                const relPath = newFolder + r.rel_path.slice(oldFolder.length);
                q.moveFile.run(relPath, folder, r.id);
            }
            raw.exec('COMMIT');
        } catch (e) {
            raw.exec('ROLLBACK');
            throw e;
        }
        return rows.length;
    }

    return {
        MARKER,
        root,
        status,
        online,
        scan,
        folders,
        allFolders,
        browse,
        files,
        get: (id) => q.get.get(id) || null,
        getShaped: (id) => {
            const r = q.get.get(id);
            return r ? shapeFile(r) : null;
        },
        remove(id) {
            q.del.run(id);
            q.delProgress.run(id);
        },
        counts: () => q.counts.get(),
        config: () => q.config.get(),
        setPasscode: (hash, numeric) => q.setPasscode.run(hash, numeric ? 1 : 0, new Date(now()).toISOString()),
        setFails: (count, lockedUntil) => q.setFails.run(count, lockedUntil || null),
        setAutolockMin: (min) => q.setAutolock.run((min === null || min === undefined) ? null : min, new Date(now()).toISOString()),
        progress: (id) => {
            const p = q.progress.get(id);
            return p ? { positionMs: p.position_ms, durationMs: p.duration_ms, updatedAt: p.updated_at } : null;
        },
        setProgress: (id, positionMs, durationMs) => q.setProgress.run(id, Math.max(0, Math.round(positionMs)), Number.isFinite(durationMs) ? Math.round(durationMs) : null, new Date(now()).toISOString()),
        clearProgress: (id) => q.delProgress.run(id),
        setWatched: (id, watched) => q.setWatched.run(watched ? 1 : 0, watched ? new Date(now()).toISOString() : null, id),
        markFinished: (id) => q.markFinished.run(new Date(now()).toISOString(), id),
        renameFile: (id, relPath, name) => q.renameFile.run(relPath, name, id),
        moveFile: (id, relPath, folder) => q.moveFile.run(relPath, folder, id),
        renameFolder,
        setThumb: (id, state, durationMs) => q.setThumb.run(state, Number.isFinite(durationMs) ? durationMs : null, id),
        resetFailedThumbs: () => q.resetFailedThumbs.run().changes || 0,
        setMediaInfo: (id, info) => q.setMediaInfo.run(
            Number.isFinite(info.durationMs) ? info.durationMs : null,
            Number.isFinite(info.width) ? info.width : null,
            Number.isFinite(info.height) ? info.height : null,
            info.vcodec || null,
            info.acodec || null,
            Number.isFinite(info.fps) ? info.fps : null,
            Number.isFinite(info.bitrate) ? info.bitrate : null,
            id
        ),
        pendingThumbs: (limit = 20) => q.pendingThumbs.all(limit),
    };
}

module.exports = { createStore, MIGRATIONS, MARKER, shapeFile };
