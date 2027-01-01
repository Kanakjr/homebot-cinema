'use strict';
// Connects completed staged downloads (in stagingDir) into clean /Movies and /TV folders,
// stripping torrent junk (.txt, .nfo, Sample/, etc.), supporting preview | move | hardlink modes,
// plus disk-space guard helpers. Never overwrites existing files and never leaves media roots.

const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const { parseName, isVideoFile, isInsideRoots, mediaRoots } = require('../../../server/sdk');

const SUB_RE = /\.(srt|ass|ssa|sub|idx|vtt|sup)$/i;
const SAMPLE_RE = /(^|[\s._/-])sample([\s._-]|$)/i;
const JUNK_RE = /\.(txt|nfo|url|website|webloc|html?|lnk|sfv|md5|torrent|nzb|diz|DS_Store)$/i;

const safeName = (s) => String(s || '')
    .replace(/[\\/:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

// a video this large is a film or episode with "sample" in its name, not a release sample
const MAX_SAMPLE_BYTES = 200 * 1024 * 1024;

const pad2 = (n) => String(n).padStart(2, '0');

function diskStats(targetDir) {
    let probe = targetDir || '/downloads';
    while (!fs.existsSync(probe) && path.dirname(probe) !== probe) {
        probe = path.dirname(probe);
    }
    try {
        if (typeof fs.statfsSync === 'function') {
            const st = fs.statfsSync(probe);
            const totalBytes = st.blocks * st.bsize;
            const freeBytes = st.bavail * st.bsize;
            const usedBytes = Math.max(0, totalBytes - freeBytes);
            return {
                path: probe,
                totalBytes,
                freeBytes,
                freeGB: Math.round((freeBytes / 1e9) * 10) / 10,
                totalGB: Math.round((totalBytes / 1e9) * 10) / 10,
                percentUsed: totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 100) : 0,
            };
        }
    } catch (_) { /* statfs unavailable */ }
    return null;
}

function formatTags(parsed) {
    const tags = [];
    if (parsed.resolution) tags.push(parsed.resolution);
    if (parsed.source) tags.push(parsed.source);
    if (parsed.codec) tags.push(parsed.codec);
    return tags.length ? ` (${tags.join(' ')})` : '';
}

function walkFiles(basePath) {
    const out = [];
    if (!fs.existsSync(basePath)) return out;
    const st = fs.statSync(basePath);
    if (st.isFile()) return [{ full: basePath, rel: path.basename(basePath), size: st.size }];
    const stack = [{ dir: basePath, prefix: '' }];
    while (stack.length) {
        const { dir, prefix } = stack.pop();
        let entries = [];
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { continue; }
        for (const e of entries) {
            if (e.name.startsWith('.')) continue;
            const full = path.join(dir, e.name);
            const rel = prefix ? `${prefix}/${e.name}` : e.name;
            if (e.isDirectory()) stack.push({ dir: full, prefix: rel });
            else if (e.isFile()) {
                try { out.push({ full, rel, size: fs.statSync(full).size }); } catch (_) { /* vanished */ }
            }
        }
    }
    return out;
}

// Removes the folder and its sub-folders as far as they are empty; anything still holding a file stays.
function removeEmptyTree(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.isDirectory()) removeEmptyTree(path.join(dir, e.name));
    }
    try { fs.rmdirSync(dir); } catch (e) { if (e.code !== 'ENOTEMPTY') throw e; }
}

function isTargetInsideRoots(targetPath, roots) {
    let probe = path.resolve(targetPath);
    while (!fs.existsSync(probe) && path.dirname(probe) !== probe) {
        probe = path.dirname(probe);
    }
    let real;
    try { real = fs.realpathSync(probe); } catch (_) { return false; }
    return roots.some((r) => real === r || real.startsWith(`${r}${path.sep}`));
}

function createStagingService({ downloadsManager, library, settings, events, hooks, log }) {
    const isUnderStaging = (p, stagingDir) => {
        if (!p || !stagingDir) return false;
        const norm = path.posix.normalize(p);
        const root = path.posix.normalize(stagingDir).replace(/\/+$/, '');
        return norm === root || norm.startsWith(`${root}/`);
    };

    const episodeKey = (name) => {
        const p = parseName(name);
        return p.episode === null || p.episode === undefined ? null : `${p.season}:${p.episode}`;
    };

    // whole: episode -> size of its largest video without "sample" in its name (films under the key null)
    function buildTargetForFile(record, fileObj, cfg, whole) {
        const base = path.basename(fileObj.rel);
        // a sample is smaller than the full video beside it: the only file of a film or episode is not a sample of it
        const key = episodeKey(base);
        const isSample = isVideoFile(base) && SAMPLE_RE.test(fileObj.rel) && fileObj.size < MAX_SAMPLE_BYTES && (whole.get(key) || 0) > fileObj.size;
        if (isSample || JUNK_RE.test(base)) {
            return { action: 'junk', from: fileObj.full, to: null, reason: isSample ? 'sample' : 'junk' };
        }
        const isVid = isVideoFile(base) && !/\.tmp\.mp4$/i.test(base); // a conversion not finished
        const isSub = SUB_RE.test(base);
        if (!isVid && !isSub) {
            return { action: 'ignore', from: fileObj.full, to: null, reason: 'other' };
        }

        const p = parseName(base);
        const ext = path.extname(base);
        const type = record.type === 'series' ? 'series' : 'movie';

        if (type === 'movie') {
            const title = safeName(record.title || p.title || 'Movie');
            const year = record.year || p.year;
            const folderName = year ? `${title} (${year})` : title;
            const fileStem = isVid ? `${folderName}${formatTags(p)}` : `${folderName}`;
            const to = isSub
                ? path.join(cfg.moviesDir, folderName, 'Subs', base)
                : path.join(cfg.moviesDir, folderName, `${fileStem}${ext}`);
            return { action: isVid ? 'move' : 'subtitle', from: fileObj.full, to };
        }

        const show = safeName(record.showTitle || record.title || p.title || 'Show');
        const showFolder = record.year ? `${show} (${record.year})` : show;
        const season = p.season !== null && p.season !== undefined ? p.season : (record.season !== null && record.season !== undefined ? record.season : 1);
        const ep = p.episode !== null && p.episode !== undefined ? p.episode : (!record.isPack ? record.episode : null);
        const seasonDir = path.join(cfg.tvDir, showFolder, `Season ${pad2(season)}`);
        if (isSub) {
            return { action: 'subtitle', from: fileObj.full, to: path.join(seasonDir, 'Subs', base) };
        }
        if (ep !== null && ep !== undefined) {
            const fileStem = `${showFolder} - S${pad2(season)}E${pad2(ep)}${formatTags(p)}`;
            return { action: 'move', from: fileObj.full, to: path.join(seasonDir, `${fileStem}${ext}`) };
        }
        return { action: 'move', from: fileObj.full, to: path.join(seasonDir, base) };
    }

    // Several files can come out with one name (a film and its featurettes, "English.srt" in two folders). The largest video
    // keeps it; the others go to Extras/ (subtitles: Subs/Other/) under their own path, so none is left out.
    function separate(actions, files, scanTarget) {
        const size = new Map(files.map((f) => [f.full, f.size]));
        const taken = new Set();
        const moves = actions.filter((a) => a.to).sort((a, b) => size.get(b.from) - size.get(a.from) || a.from.localeCompare(b.from));
        for (const a of moves) {
            if (taken.has(a.to.toLowerCase())) {
                const own = path.relative(scanTarget, a.from);
                a.to = a.action === 'subtitle'
                    ? path.join(path.dirname(a.to), 'Other', own)
                    : path.join(path.dirname(a.to), 'Extras', own);
            }
            taken.add(a.to.toLowerCase());
        }
        return actions;
    }

    function planStaged() {
        const cfg = settings.get();
        const downloads = downloadsManager && downloadsManager.downloads ? Object.values(downloadsManager.downloads) : [];
        const items = [];
        for (const rec of downloads) {
            if (!rec || rec.status !== 'completed' || rec.organizedAt) continue;
            // leftover: what a partial move left in staging, after the record had already followed its video out
            const leftover = rec.leftover && isUnderStaging(rec.leftover.path, cfg.stagingDir) ? rec.leftover : null;
            if (!leftover && !isUnderStaging(rec.downloadDir, cfg.stagingDir)) continue;
            const rootCandidate = leftover
                ? (fs.existsSync(leftover.path) ? leftover.path : null)
                : rec.filePath && fs.existsSync(rec.filePath) ? (rec.isPack ? path.dirname(rec.filePath) : rec.filePath) : null;
            if (!rootCandidate) continue;
            // If a torrent created a subfolder inside stagingDir, walk that subfolder only (never all of stagingDir).
            const relFromStaging = path.relative(cfg.stagingDir, rootCandidate);
            const firstSeg = relFromStaging.split(path.sep)[0];
            if (firstSeg === '..') continue; // no longer in staging
            // directly in stagingDir (a pack of one file): that file, never the whole of stagingDir
            const scanTarget = firstSeg && !firstSeg.startsWith('.') ? path.join(cfg.stagingDir, firstSeg) : (leftover ? rootCandidate : rec.filePath);
            // being converted: ffmpeg is still writing beside the source, and a move would take the half-written file
            const converting = [...(downloadsManager.remuxingJobs || [])];
            if (converting.some((p) => p === scanTarget || p.startsWith(scanTarget + path.sep))) continue;
            const files = walkFiles(scanTarget);
            const whole = new Map();
            for (const f of files.filter((x) => isVideoFile(x.rel) && !SAMPLE_RE.test(x.rel))) {
                const key = episodeKey(path.basename(f.rel));
                whole.set(key, Math.max(f.size, whole.get(key) || 0));
            }
            // after a partial move the full video is gone from here: what was a sample then still is
            const actions = separate(files.map((f) => (leftover && leftover.samples.includes(f.full)
                ? { action: 'junk', from: f.full, to: null, reason: 'sample' }
                : buildTargetForFile(rec, f, cfg, whole))), files, scanTarget);
            items.push({
                id: rec.id,
                title: rec.title,
                type: rec.type,
                isPack: !!rec.isPack,
                imdbId: rec.imdbId || null,
                mode: cfg.organizeMode,
                scanTarget,
                moves: actions.filter((a) => a.action === 'move' || a.action === 'subtitle'),
                junk: actions.filter((a) => a.action === 'junk'),
                ignored: actions.filter((a) => a.action === 'ignore'),
            });
        }
        return { mode: cfg.organizeMode, stagingDir: cfg.stagingDir, moviesDir: cfg.moviesDir, tvDir: cfg.tvDir, items };
    }

    // To another drive: copied beside the target under a temporary name, and given the real name only when complete, so
    // a copy cut short is never taken for the file. Not blocking: a film takes minutes.
    async function copyVerified(from, to) {
        const tmp = path.join(path.dirname(to), `.${crypto.randomBytes(8).toString('hex')}.partial`);
        try {
            const before = fs.statSync(from);
            await fs.promises.copyFile(from, tmp, fs.constants.COPYFILE_EXCL);
            const after = fs.statSync(from);
            fs.utimesSync(tmp, before.atime, before.mtime); // lets a later run recognise the copy
            if (fs.statSync(tmp).size !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
                throw new Error('copy_incomplete');
            }
            if (fs.existsSync(to)) return false; // taken while copying: never overwrite
            fs.renameSync(tmp, to);
            return true;
        } finally {
            fs.rmSync(tmp, { force: true });
        }
    }

    // a hardlink of the source, or a copy made of it by an earlier run (same size and time)
    function alreadyThere(from, to) {
        const a = fs.statSync(from);
        const b = fs.statSync(to);
        return (a.dev === b.dev && a.ino === b.ino) || (a.size === b.size && Math.abs(a.mtimeMs - b.mtimeMs) < 2000);
    }

    async function placeFile(from, to, mode) {
        // only where the source is kept: a move never treats a file it did not place as its own
        if (fs.existsSync(to)) return mode === 'hardlink' && alreadyThere(from, to) ? { ok: true, method: 'already', from, to } : { skipped: 'exists', from, to };
        fs.mkdirSync(path.dirname(to), { recursive: true });
        try {
            if (mode === 'hardlink') fs.linkSync(from, to);
            else fs.renameSync(from, to);
            return { ok: true, method: mode === 'hardlink' ? 'hardlink' : 'move', from, to };
        } catch (e) {
            if (e.code !== 'EXDEV') throw e;
        }
        if (!await copyVerified(from, to)) return { skipped: 'exists', from, to };
        if (mode === 'hardlink') return { ok: true, method: 'copy', from, to };
        fs.unlinkSync(from); // only now that the copy is in place and complete
        return { ok: true, method: 'move-copy', from, to };
    }

    // one run at a time: a copy outlasts the two minutes between automatic checks
    let running = false;
    function organize(options) {
        if (running) throw Object.assign(new Error('already_running'), { status: 409 });
        running = true;
        return run(options).finally(() => { running = false; });
    }

    async function run({ ids = null, modeOverride = null } = {}) {
        const cfg = settings.get();
        const mode = modeOverride === 'move' || modeOverride === 'hardlink'
            ? modeOverride
            : (cfg.organizeMode === 'preview' ? 'hardlink' : cfg.organizeMode);
        const plan = planStaged();
        const roots = mediaRoots();
        const chosen = Array.isArray(ids) && ids.length ? plan.items.filter((i) => ids.includes(i.id)) : plan.items;
        const results = [];
        let movedTotal = 0;

        for (const item of chosen) {
            const placed = [];
            const errors = [];
            const junkRemoved = [];
            for (const m of item.moves) {
                if (!isInsideRoots(m.from, roots)) {
                    errors.push({ from: m.from, error: 'outside_roots' });
                    continue;
                }
                if (!isTargetInsideRoots(m.to, roots)) {
                    errors.push({ from: m.from, to: m.to, error: 'target_outside_roots' });
                    continue;
                }
                try {
                    const res = await placeFile(m.from, m.to, mode);
                    placed.push(res);
                    if (res.ok && res.method !== 'already') movedTotal++;
                } catch (e) {
                    errors.push({ from: m.from, to: m.to, error: e.message });
                }
            }

            if (mode === 'move' && errors.length === 0) {
                for (const j of item.junk) {
                    try {
                        if (isInsideRoots(j.from, roots)) {
                            fs.unlinkSync(j.from);
                            junkRemoved.push(j.from);
                        }
                    } catch (_) { /* ignore */ }
                }
                // Remove empty folders left inside stagingDir (never stagingDir itself). Files not moved stay: a target
                // that already existed, artwork and the like.
                if (item.scanTarget !== cfg.stagingDir && isUnderStaging(item.scanTarget, cfg.stagingDir)) {
                    try {
                        if (fs.existsSync(item.scanTarget) && fs.statSync(item.scanTarget).isDirectory()) removeEmptyTree(item.scanTarget);
                    } catch (_) { /* ignore */ }
                }
            }

            const left = placed.filter((p) => p.skipped);
            if (left.length && log && log.warn) log.warn(`${left.length} staged file(s) of "${item.title}" left in place: the target already exists`);

            // the record follows its file, and no longer the torrent: the file is not where the torrent has it
            const record = downloadsManager.downloads[item.id];
            const moves = mode === 'move' ? placed.filter((p) => p.ok) : [];
            if (record && moves.some((p) => p.from === record.filePath)) {
                record.movedOut = true;
                if (typeof downloadsManager.filesMoved === 'function') downloadsManager.filesMoved(moves);
            }

            const complete = errors.length === 0 && placed.length > 0 && placed.every((p) => p.ok);
            if (record && mode === 'move' && !complete && (record.movedOut || record.leftover)) {
                record.leftover = { path: item.scanTarget, samples: item.junk.filter((j) => j.reason === 'sample').map((j) => j.from) };
                if (typeof downloadsManager.saveDownloads === 'function') downloadsManager.saveDownloads();
            }

            if (complete) {
                const rec = downloadsManager.downloads[item.id];
                if (rec) {
                    delete rec.leftover;
                    rec.organizedAt = new Date().toISOString();
                    rec.organizedMode = mode;
                    if (typeof downloadsManager.saveDownloads === 'function') downloadsManager.saveDownloads();
                }
            }
            results.push({ id: item.id, title: item.title, mode, placed, junkRemoved, errors });
        }

        if (movedTotal > 0) {
            if (events && typeof events.emit === 'function') {
                events.emit('library');
                events.emit('downloads');
            }
            if (library && typeof library.scan === 'function') {
                setTimeout(() => { try { library.scan(); } catch (_) { /* ignore */ } }, 1000);
            }
            if (hooks && typeof hooks.emit === 'function') {
                hooks.emit('notify', {
                    source: 'torrents',
                    title: 'Staged downloads organized',
                    text: `Organized ${movedTotal} file(s) (${mode}) from ${cfg.stagingDir}.`,
                });
            }
            if (log && log.info) log.info(`organized ${movedTotal} staged file(s) via ${mode}`);
        }

        return { mode, movedTotal, results };
    }

    return { planStaged, organize, diskStats };
}

module.exports = { createStagingService, diskStats };
