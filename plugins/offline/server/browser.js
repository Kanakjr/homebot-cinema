'use strict';
// Plugin "offline": copies a web browser can play and keep (the web page's "Download", kept in the browser's own storage).
// Safari and Chrome play an MP4 with H.264, HEVC (tagged hvc1, not hev1), AV1 or VP9 video and AAC audio. An MKV/AVI file
// gets a twin: the same name with .mp4, beside it. That is the convention the web player's remux already uses: the library
// skips the twin and deletes it with the original. One ffmpeg pass copies the video, turns the first audio track into
// stereo AAC and writes the text subtitle tracks out as WebVTT (into the plugin's data folder: they are small).
// Twins made here are listed (offline_twins) and deleted after TWIN_KEEP_MS without a download. Pure helpers are exported
// for tests (test/offline.nt.js); routes are in index.js.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const S = require('./subs');

const VIDEO_OK = new Set(['h264', 'hevc', 'av1', 'vp9']);
const AUDIO_COPY = new Set(['aac', 'mp3']);
const TEXT_SUBS = new Set(['subrip', 'ass', 'ssa', 'mov_text', 'webvtt', 'text']);
const MP4_EXT = /\.(mp4|m4v)$/i;
const TWIN_SOURCE_EXT = /\.(mkv|avi|webm)$/i;
const MAX_SUBS = 12;
const FAIL_KEEP_MS = 10 * 60 * 1000;
const STALL_MS = 5 * 60 * 1000;
const TWIN_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const SUBS_KEEP_MS = 60 * 24 * 60 * 60 * 1000;

/** ffprobe JSON -> { duration, video, audio[], subs[] } (the parts this plugin uses). */
function parseProbe(json) {
    const streams = (json && Array.isArray(json.streams)) ? json.streams : [];
    const lang = (s) => { const l = S.normLang(s.tags && s.tags.language); return l === 'und' ? null : l; };
    const v = streams.find((s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
    return {
        duration: Number(json && json.format && json.format.duration) || Number(v && v.duration) || 0,
        video: v ? { codec: v.codec_name, tag: v.codec_tag_string || '', profile: v.profile || '', level: Number(v.level), pixFmt: v.pix_fmt || '' } : null,
        audio: streams.filter((s) => s.codec_type === 'audio').map((a) => ({ index: a.index, codec: a.codec_name, lang: lang(a), channels: a.channels || 0 })),
        subs: streams.filter((s) => s.codec_type === 'subtitle').map((s) => ({
            index: s.index, codec: s.codec_name, lang: lang(s), forced: !!(s.disposition && s.disposition.forced),
            title: String((s.tags && s.tags.title) || '').slice(0, 80), text: TEXT_SUBS.has(s.codec_name),
        })),
    };
}

/** The MIME type with codecs (RFC 6381, close enough for canPlayType) of a probed MP4. */
function mimeOf(info) {
    const parts = [];
    const v = info.video;
    if (v) {
        const lvl = Number.isFinite(v.level) && v.level > 0 ? v.level : null;
        const tenBit = /10/.test(v.pixFmt);
        if (v.codec === 'h264') {
            const p = /high 10/i.test(v.profile) ? '6E00' : /high/i.test(v.profile) ? '6400' : /main/i.test(v.profile) ? '4D40' : /baseline/i.test(v.profile) ? '42E0' : '6400';
            parts.push(`avc1.${p}${(lvl || 40).toString(16).toUpperCase().padStart(2, '0')}`);
        } else if (v.codec === 'hevc') {
            const p = /main 10/i.test(v.profile) ? '2.4' : /rext/i.test(v.profile) ? '4.10' : /main/i.test(v.profile) ? '1.6' : (tenBit ? '2.4' : '1.6');
            parts.push(`${v.tag === 'hev1' ? 'hev1' : 'hvc1'}.${p}.L${lvl || 120}.B0`);
        } else if (v.codec === 'av1') {
            parts.push(`av01.0.${String(lvl !== null && lvl < 32 ? lvl : 8).padStart(2, '0')}M.${tenBit ? '10' : '08'}`);
        } else if (v.codec === 'vp9') {
            parts.push(`vp09.00.${String(lvl || 40).padStart(2, '0')}.${tenBit ? '10' : '08'}`);
        }
    }
    const a = info.audio[0];
    if (a) parts.push({ aac: 'mp4a.40.2', mp3: 'mp4a.40.34', ac3: 'ac-3', eac3: 'ec-3', opus: 'opus', flac: 'fLaC' }[a.codec] || a.codec);
    return parts.length ? `video/mp4; codecs="${parts.join(', ')}"` : 'video/mp4';
}

/** Whether a probed MP4 is what this plugin hands browsers: video they play, HEVC tagged hvc1, AAC/MP3 audio (or none). */
function browserReady(info) {
    const v = info && info.video;
    if (!v || !VIDEO_OK.has(v.codec)) return false;
    if (v.codec === 'hevc' && v.tag !== 'hvc1') return false;
    return !info.audio.length || AUDIO_COPY.has(info.audio[0].codec);
}

/** The file a browser downloads for a library file: the MP4 itself, or the twin beside an MKV/AVI/WebM (null: neither). */
function targetFor(src) {
    if (MP4_EXT.test(src)) return src;
    if (TWIN_SOURCE_EXT.test(src)) return src.replace(TWIN_SOURCE_EXT, '.mp4');
    return null;
}

/** ffmpeg arguments for one pass: the twin (when `twin`) and each subtitle track as WebVTT (`subs`: [{ index, out }]). */
function ffmpegArgs(src, info, twin, subs) {
    const args = ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', '-i', src, '-progress', 'pipe:1', '-nostats'];
    if (twin) {
        args.push('-map', '0:v:0', '-map', '0:a:0?', '-sn', '-dn', '-map_chapters', '-1', '-c:v', 'copy');
        if (info.video && info.video.codec === 'hevc') args.push('-tag:v', 'hvc1');
        if (info.audio.length && AUDIO_COPY.has(info.audio[0].codec)) args.push('-c:a', 'copy');
        else args.push('-c:a', 'aac', '-ac', '2', '-b:a', '192k');
        args.push('-movflags', '+faststart', '-f', 'mp4', twin);
    }
    for (const s of subs) args.push('-map', `0:${s.index}`, '-c:s', 'webvtt', '-f', 'webvtt', s.out);
    return args;
}

/** Text subtitle tracks worth extracting: the ones in a language, then untagged ones; no repeats, at most MAX_SUBS. */
function subsToExtract(info) {
    const text = info.subs.filter((s) => s.text);
    return [...text.filter((s) => s.lang), ...text.filter((s) => !s.lang)].slice(0, MAX_SUBS);
}

const etagOf = (st) => `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;

/** Serve a file with Range and If-Range, never cached on the way (Cloudflare caches media by extension otherwise). */
function sendFile(req, res, file, cacheControl) {
    let st;
    try { st = fs.statSync(file); } catch (_) { return res.status(404).json({ error: 'not_found' }); }
    const size = st.size;
    const etag = etagOf(st);
    res.set({ 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', ETag: etag, 'Cache-Control': cacheControl, 'Last-Modified': st.mtime.toUTCString() });
    let start = 0;
    let end = size - 1;
    let partial = false;
    const range = req.headers.range;
    const ifRange = req.headers['if-range'];
    if (range && (!ifRange || ifRange === etag)) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
        if (m && (m[1] || m[2])) {
            if (m[1]) { start = Number(m[1]); end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1; } else { start = Math.max(0, size - Number(m[2])); }
            if (start >= size || start > end) { res.set('Content-Range', `bytes */${size}`); return res.status(416).end(); }
            partial = true;
        }
    }
    res.status(partial ? 206 : 200).set('Content-Length', String(size ? end - start + 1 : 0));
    if (partial) res.set('Content-Range', `bytes ${start}-${end}/${size}`);
    if (req.method === 'HEAD' || !size) return res.end();
    const stream = fs.createReadStream(file, { start, end });
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
    return undefined;
}

function probeFile(file) {
    return new Promise((resolve, reject) => {
        execFile('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file],
            { timeout: 60000, maxBuffer: 8 * 1024 * 1024 }, (err, out) => {
                if (err) return reject(new Error(`ffprobe: ${err.message.split('\n')[0]}`));
                try { return resolve(parseProbe(JSON.parse(out))); } catch (e) { return reject(e); }
            });
    });
}

function runFfmpeg(args, duration, onProgress) {
    return new Promise((resolve, reject) => {
        const proc = spawn('ffmpeg', args);
        let err = '';
        let last = Date.now();
        const watch = setInterval(() => { if (Date.now() - last > STALL_MS) proc.kill('SIGKILL'); }, 30000);
        if (watch.unref) watch.unref();
        proc.stdout.on('data', (d) => {
            last = Date.now();
            const m = /out_time_(?:us|ms)=(\d+)/g;
            let x;
            let us = null;
            while ((x = m.exec(String(d)))) us = Number(x[1]);
            if (us !== null && duration > 0) onProgress(Math.min(0.99, us / 1e6 / duration));
        });
        proc.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
        proc.on('error', (e) => { clearInterval(watch); reject(e); });
        proc.on('close', (code) => {
            clearInterval(watch);
            if (code === 0) resolve(); else reject(new Error(`ffmpeg exited ${code}: ${err.trim().split('\n').pop() || 'no output'}`));
        });
    });
}

/**
 * The browser copies of library files. `deps`: { library, downloads, isInsideRoots, raw (SQLite), dataPath, log,
 * probe?, ffmpeg? (tests) }.
 */
function createBrowserCopies(deps) {
    const { library, downloads, isInsideRoots, raw, dataPath, log } = deps;
    const probe = deps.probe || probeFile;
    const ffmpeg = deps.ffmpeg || runFfmpeg;
    const subsRoot = path.join(dataPath, 'subs');
    const jobs = new Map(); // src -> { state: 'queued'|'running', progress }
    const failures = new Map(); // src -> { error, at }
    const probes = new Map(); // `${file}|${size}|${mtime}` -> info
    let chain = Promise.resolve(); // one ffmpeg pass at a time: they are disk-bound

    const twins = {
        add: (p) => raw.prepare(`INSERT INTO offline_twins (path, made_at, used_at) VALUES (?, ?, ?)
            ON CONFLICT(path) DO UPDATE SET used_at = excluded.used_at`).run(p, Date.now(), Date.now()),
        touch: (p) => raw.prepare('UPDATE offline_twins SET used_at = ? WHERE path = ?').run(Date.now(), p),
        old: (before) => raw.prepare('SELECT path FROM offline_twins WHERE used_at < ?').all(before).map((r) => r.path),
        drop: (p) => raw.prepare('DELETE FROM offline_twins WHERE path = ?').run(p),
    };

    const statOf = (p) => { try { return fs.statSync(p); } catch (_) { return null; } };

    async function probeCached(file) {
        const st = statOf(file);
        if (!st) throw new Error('gone');
        const key = `${file}|${st.size}|${st.mtimeMs}`;
        if (!probes.has(key)) {
            if (probes.size > 500) probes.clear();
            probes.set(key, await probe(file));
        }
        return probes.get(key);
    }

    /** Folder for one source's extracted subtitles (named by its path, size and date: a replaced file gets new ones). */
    function subsDirFor(src) {
        const st = statOf(src);
        if (!st) return null;
        const id = crypto.createHash('sha256').update(`${src}\n${st.size}\n${Math.floor(st.mtimeMs)}`).digest('hex').slice(0, 20);
        return path.join(subsRoot, id);
    }

    /** Extracted subtitles of a source: [{ path, lang, forced, title }], or null when they were never extracted. */
    function embeddedSubs(src) {
        const dir = subsDirFor(src);
        if (!dir) return null;
        try {
            const list = JSON.parse(fs.readFileSync(path.join(dir, 'subs.json'), 'utf8'));
            return list.map((s) => ({ ...s, path: path.join(dir, path.basename(s.file)) })).filter((s) => fs.existsSync(s.path));
        } catch (_) {
            return null;
        }
    }

    async function work(src) {
        const job = jobs.get(src);
        job.state = 'running';
        const info = await probeCached(src);
        if (!info.video || !VIDEO_OK.has(info.video.codec)) {
            throw new Error(`Browsers can't play this video format (${info.video ? info.video.codec : 'none'}). The Mac app can.`);
        }
        const target = targetFor(src);
        let twin = null;
        let existed = false;
        if (target !== src) {
            const st = statOf(target);
            existed = Boolean(st);
            const ok = st && browserReady(await probeCached(target).catch(() => null));
            if (!ok) twin = target;
        }
        const dir = subsDirFor(src);
        if (!dir) throw new Error('The file is gone from the server');
        const subs = embeddedSubs(src) ? [] : subsToExtract(info).map((s, i) => ({ ...s, out: path.join(dir, `.tmp-${i}.vtt`), file: `${i}.vtt` }));
        if (subs.length) fs.mkdirSync(dir, { recursive: true });
        const tmpTwin = twin ? `${twin}.offline-tmp` : null;
        if (twin || subs.length) {
            try {
                await ffmpeg(ffmpegArgs(src, info, tmpTwin, subs), info.duration, (p) => { job.progress = p; });
            } catch (e) {
                for (const f of [tmpTwin, ...subs.map((s) => s.out)]) if (f) fs.rmSync(f, { force: true });
                throw e;
            }
        }
        if (twin) {
            fs.renameSync(tmpTwin, twin);
            // a twin core made (the web player's remux) is fixed in place but stays core's: the sweep never deletes it
            if (!existed) twins.add(twin);
        }
        if (dir && !embeddedSubs(src)) {
            const kept = [];
            for (const s of subs) {
                const st = statOf(s.out);
                if (st && st.size > 10) { fs.renameSync(s.out, path.join(dir, s.file)); kept.push({ file: s.file, lang: s.lang, forced: s.forced, title: s.title }); } else fs.rmSync(s.out, { force: true });
            }
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(path.join(dir, 'subs.json'), JSON.stringify(kept));
        }
    }

    function start(src) {
        jobs.set(src, { state: 'queued', progress: 0 });
        failures.delete(src);
        chain = chain.then(() => work(src)).then(() => { jobs.delete(src); }, (e) => {
            jobs.delete(src);
            failures.set(src, { error: e.message, at: Date.now() });
            log.warn(`browser copy of ${path.basename(src)} failed:`, e.message);
        });
    }

    /** Where a library file stands, starting its copy when needed ({ state: 'preparing'|'ready'|'failed', ... }), or null. */
    async function status(fileId, { begin = true } = {}) {
        const src = library.filePath(fileId);
        if (!src || !isInsideRoots(src) || !statOf(src)) return null;
        const job = jobs.get(src);
        if (job) return { state: 'preparing', progress: job.state === 'running' ? Number(job.progress.toFixed(3)) : 0, queued: job.state === 'queued' };
        // the web player's own remux of the same file: wait for it (its twin is then checked like any other)
        if (downloads && downloads.remuxingJobs && downloads.remuxingJobs.has(src)) return { state: 'preparing', progress: 0 };
        const failed = failures.get(src);
        if (failed && Date.now() - failed.at < FAIL_KEEP_MS) return { state: 'failed', error: failed.error };
        const target = targetFor(src);
        const st = target && statOf(target);
        let info = null;
        if (st) info = await probeCached(target).catch(() => null);
        const ready = info && (target === src ? info.video && VIDEO_OK.has(info.video.codec) : browserReady(info));
        const subs = ready && embeddedSubs(src);
        if (subs) {
            const mark = path.join(subsDirFor(src), 'subs.json');
            const m = statOf(mark);
            if (m && Date.now() - m.mtimeMs > 24 * 60 * 60 * 1000) { const t = new Date(); fs.utimesSync(mark, t, t); }
            return { state: 'ready', size: st.size, etag: etagOf(st), mime: mimeOf(info), subtitles: subs.length };
        }
        if (!target) return { state: 'failed', error: 'Browsers can\'t play this kind of file. The Mac app can.' };
        if (!begin) return { state: 'none' };
        start(src);
        return { state: 'preparing', progress: 0, queued: true };
    }

    /** The file to send for a library file, when its copy is ready. */
    function fileFor(fileId) {
        const src = library.filePath(fileId);
        if (!src || !isInsideRoots(src) || jobs.has(src)) return null;
        const target = targetFor(src);
        if (!target || !isInsideRoots(target) || !statOf(target)) return null;
        if (target !== src) twins.touch(target);
        return target;
    }

    /** Delete twins this plugin made that nobody downloaded for TWIN_KEEP_MS, and subtitles nobody asked for in SUBS_KEEP_MS.
     *  A twin is only deleted while its original sits beside it (never an MP4 that is the original). */
    function sweep(now = Date.now()) {
        let removed = 0;
        for (const p of twins.old(now - TWIN_KEEP_MS)) {
            const stem = p.replace(/\.mp4$/i, '');
            const hasOriginal = ['.mkv', '.avi', '.webm', '.MKV', '.AVI'].some((e) => fs.existsSync(stem + e));
            const busy = [...jobs.keys()].some((src) => targetFor(src) === p);
            if (busy) continue;
            if (hasOriginal && isInsideRoots(p) && fs.existsSync(p)) { fs.rmSync(p, { force: true }); removed += 1; }
            twins.drop(p);
        }
        let entries = [];
        try { entries = fs.readdirSync(subsRoot, { withFileTypes: true }); } catch (_) { /* none yet */ }
        for (const e of entries) {
            const dir = path.join(subsRoot, e.name);
            const st = e.isDirectory() && statOf(path.join(dir, 'subs.json'));
            if (st && now - st.mtimeMs > SUBS_KEEP_MS) fs.rmSync(dir, { recursive: true, force: true });
        }
        return removed;
    }

    return { status, fileFor, embeddedSubs, sweep, settle: () => chain };
}

module.exports = {
    createBrowserCopies, parseProbe, mimeOf, browserReady, targetFor, ffmpegArgs, subsToExtract, sendFile, etagOf,
    TWIN_KEEP_MS, MAX_SUBS,
};
