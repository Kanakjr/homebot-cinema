'use strict';
// Thumbnails for the Locked folder, made on this server only (nothing is looked up online): the same-name cover image
// when a video has one, else one frame grabbed with ffmpeg. ffprobe also gives the duration. Files: <dir>/<id>.jpg, where
// dir is a hidden folder on the locked drive itself (VAULT_DIR/.cinema-thumbs), so private frames never sit in data/
// (which backups may copy to the cloud). The folder is only created while the drive is connected.
// A request for a missing thumbnail jumps the queue; the rest are made in the background, two at a time.

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const { resolveInside, sidecarImage } = require('./media');

const SCALE = 'scale=480:-2';

function parseFps(rate) {
    const m = /^(\d+)\/(\d+)$/.exec(String(rate || '').trim());
    if (m) {
        const den = Number(m[2]);
        if (!den) return null;
        const val = Number(m[1]) / den;
        return Number.isFinite(val) && val > 0 ? Math.round(val * 100) / 100 : null;
    }
    const n = Number(rate);
    return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null;
}

function execFileP(cmd, args, { timeout = 30000, nice = 0 } = {}) {
    return new Promise((resolve, reject) => {
        const child = execFile(cmd, args, { timeout, maxBuffer: 1024 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(String(stdout || ''))));
        // thumbnails must not slow down playback or the streaming server's transcodes
        if (nice && child && child.pid) {
            try { os.setPriority(child.pid, nice); } catch (_) { /* not allowed here: run at normal priority */ }
        }
    });
}

function createThumbs({ dir, store, run = execFileP, concurrency = 2, waitMs = 20000, log = console }) {
    const fileOf = (id) => path.join(dir, `${Number(id)}.jpg`);
    const jobs = new Map(); // id -> promise (made or failed)
    const urgent = [];
    let background = [];
    let active = 0;
    let stopped = false;

    async function probeMedia(src) {
        try {
            const out = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration,bit_rate:stream=codec_type,codec_name,width,height,r_frame_rate', '-of', 'json', src], { timeout: 20000, nice: 10 });
            const trimmed = String(out || '').trim();
            if (trimmed.startsWith('{')) {
                const parsed = JSON.parse(trimmed);
                const fmt = parsed.format || {};
                const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
                const v = streams.find((s) => s && s.codec_type === 'video') || {};
                const a = streams.find((s) => s && s.codec_type === 'audio') || {};
                const dur = Number(fmt.duration);
                const br = Number(fmt.bit_rate);
                return {
                    durationMs: Number.isFinite(dur) && dur > 0 ? Math.round(dur * 1000) : null,
                    bitrate: Number.isFinite(br) && br > 0 ? Math.round(br) : null,
                    width: Number.isFinite(Number(v.width)) && v.width > 0 ? Number(v.width) : null,
                    height: Number.isFinite(Number(v.height)) && v.height > 0 ? Number(v.height) : null,
                    vcodec: typeof v.codec_name === 'string' ? v.codec_name : null,
                    acodec: typeof a.codec_name === 'string' ? a.codec_name : null,
                    fps: parseFps(v.r_frame_rate),
                };
            }
            const s = Number(trimmed);
            return { durationMs: Number.isFinite(s) && s > 0 ? Math.round(s * 1000) : null };
        } catch (_) {
            return {};
        }
    }

    async function probe(id) {
        const row = store.get(id);
        if (!row) return null;
        if (!store.online()) return store.getShaped(id);
        const src = resolveInside(store.root, row.rel_path);
        if (!src) return store.getShaped(id);
        const info = await probeMedia(src);
        store.setMediaInfo(id, info);
        return store.getShaped(id);
    }

    async function make(row, { atSec = null } = {}) {
        const src = resolveInside(store.root, row.rel_path);
        if (!src) throw new Error('missing');
        const info = await probeMedia(src);
        const durationMs = info.durationMs || null;
        store.setMediaInfo(row.id, info);
        if (!store.online()) throw new Error('drive not connected');
        fs.mkdirSync(dir, { recursive: true });
        const out = fileOf(row.id);
        const tmp = `${out}.tmp.jpg`;
        const hasExplicitAt = Number.isFinite(atSec) && atSec >= 0;
        const side = hasExplicitAt ? null : sidecarImage(src);
        const grab = (at) => run('ffmpeg', ['-y', '-v', 'error', '-ss', at.toFixed(2), '-i', src, '-frames:v', '1', '-vf', SCALE, '-q:v', '5', tmp], { timeout: 30000, nice: 10 });
        try {
            if (side) {
                await run('ffmpeg', ['-y', '-v', 'error', '-i', side, '-frames:v', '1', '-vf', SCALE, '-q:v', '5', tmp], { timeout: 20000, nice: 10 });
            } else {
                const maxAt = durationMs ? Math.max(0, (durationMs / 1000) - 0.5) : null;
                const at = hasExplicitAt
                    ? (maxAt !== null ? Math.min(atSec, maxAt) : atSec)
                    : (durationMs ? Math.min((durationMs / 1000) * 0.1, 60) : 1);
                try {
                    await grab(at);
                    if (!fs.existsSync(tmp)) throw new Error('no frame');
                } catch (_) {
                    await grab(0);
                }
            }
            if (!fs.existsSync(tmp)) throw new Error('no frame');
            fs.renameSync(tmp, out);
            store.setThumb(row.id, 1, durationMs);
        } catch (e) {
            try { fs.rmSync(tmp, { force: true }); } catch (_) { /* nothing to clean */ }
            store.setThumb(row.id, -1, durationMs);
            throw e;
        }
    }

    function start(id, opts) {
        if (jobs.has(id)) return jobs.get(id);
        let done;
        const p = new Promise((resolve) => { done = resolve; });
        jobs.set(id, p);
        const row = store.get(id);
        const task = async () => {
            try {
                if (row) await make(row, opts);
            } catch (e) {
                log.warn(`thumbnail failed for file ${id}: ${e.message}`);
            } finally {
                jobs.delete(id);
                done(fs.existsSync(fileOf(id)));
            }
        };
        return { p, task };
    }

    function pump() {
        while (!stopped && active < concurrency) {
            let next = urgent.shift();
            if (!next) {
                if (!background.length) background = store.pendingThumbs(20).map((r) => r.id).filter((id) => !jobs.has(id));
                const id = background.shift();
                if (id === undefined) return;
                const s = start(id);
                if (!s.task) continue; // already running
                next = s.task;
            }
            active += 1;
            Promise.resolve(next()).finally(() => {
                active -= 1;
                pump();
            });
        }
    }

    /** Path of the thumbnail, made now if needed (waits up to waitMs); null when it cannot be made. */
    async function ensure(id, { force = false, atSec = null } = {}) {
        const out = fileOf(id);
        if (force) {
            try { fs.rmSync(out, { force: true }); } catch (_) { /* already gone */ }
            store.setThumb(id, 0, null);
        } else if (fs.existsSync(out)) {
            return out;
        }
        const row = store.get(id);
        if (!row || (!force && row.thumb_state < 0) || !store.online()) return null;
        const s = start(id, { atSec });
        if (s.task) {
            urgent.push(s.task);
            pump();
        }
        const ok = await Promise.race([s.p || s, new Promise((r) => setTimeout(() => r(false), waitMs))]);
        return ok && fs.existsSync(out) ? out : null;
    }

    const remove = (id) => { try { fs.rmSync(fileOf(id), { force: true }); } catch (_) { /* already gone */ } };

    return {
        ensure,
        probe,
        remove,
        /** Make every missing thumbnail in the background. */
        fill: () => { stopped = false; pump(); },
        stop: () => { stopped = true; },
        file: fileOf,
    };
}

module.exports = { createThumbs, execFileP };
