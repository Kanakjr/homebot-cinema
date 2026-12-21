'use strict';
// Cached ffprobe codec inspection for GET /api/downloads/info/:id (native player engine selection).
// Only inspects paths inside MEDIA_ROOTS; caches by canonical path, mtime_ms, and byte size.

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { isInsideRoots } = require('./media_paths');

const EXT_CONTAINER = {
    '.mp4': 'mp4',
    '.m4v': 'm4v',
    '.mov': 'mov',
    '.mkv': 'mkv',
    '.webm': 'webm',
    '.avi': 'avi',
    '.ts': 'mpegts',
    '.m2ts': 'mpegts',
};

function normalizeContainer(formatName, filePath) {
    const ext = path.extname(String(filePath || '')).toLowerCase();
    if (EXT_CONTAINER[ext]) return EXT_CONTAINER[ext];
    const fmt = String(formatName || '').toLowerCase();
    if (fmt.includes('matroska')) return 'mkv';
    if (fmt.includes('webm')) return 'webm';
    if (fmt.includes('avi')) return 'avi';
    if (fmt.includes('mpegts')) return 'mpegts';
    if (fmt.includes('mp4') || fmt.includes('m4a') || fmt.includes('mov')) return 'mp4';
    return fmt.split(',')[0].trim() || ext.replace(/^\./, '') || null;
}

function detectHdr(videoStream) {
    if (!videoStream || typeof videoStream !== 'object') return null;
    const tag = String(videoStream.codec_tag_string || '').toLowerCase();
    if (tag === 'dvh1' || tag === 'dvhe' || tag === 'dav1') return 'dv';
    const sideData = Array.isArray(videoStream.side_data_list) ? videoStream.side_data_list : [];
    for (const sd of sideData) {
        const type = String((sd && sd.side_data_type) || '').toLowerCase();
        if (type.includes('dovi') || type.includes('dolby vision')) return 'dv';
    }
    const transfer = String(videoStream.color_transfer || '').toLowerCase();
    if (transfer === 'smpte2084') return 'hdr10';
    if (transfer === 'arib-std-b67') return 'hlg';
    return null;
}

function parseFfprobeJson(raw, filePath) {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : (raw || {});
    const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
    const format = parsed.format || {};

    const videoStream = streams.find((s) => s && s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic === 1)) || null;
    const videoCodec = videoStream && videoStream.codec_name ? String(videoStream.codec_name).toLowerCase() : null;

    const audioCodecs = [];
    const subtitleCodecs = [];
    for (const s of streams) {
        if (!s || !s.codec_name) continue;
        const name = String(s.codec_name).toLowerCase();
        if (s.codec_type === 'audio' && !audioCodecs.includes(name)) audioCodecs.push(name);
        if (s.codec_type === 'subtitle' && !subtitleCodecs.includes(name)) subtitleCodecs.push(name);
    }

    return {
        container: normalizeContainer(format.format_name, filePath),
        videoCodec,
        audioCodecs,
        subtitleCodecs,
        hdr: detectHdr(videoStream),
    };
}

function runFfprobe(filePath) {
    return new Promise((resolve, reject) => {
        execFile(
            'ffprobe',
            ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', filePath],
            { timeout: 30000, maxBuffer: 4 * 1024 * 1024 },
            (err, stdout) => {
                if (err) return reject(err);
                resolve(String(stdout || ''));
            }
        );
    });
}

function createMediaInfoService({ db, probe = runFfprobe, roots } = {}) {
    const selectRow = db.raw.prepare('SELECT mtime_ms, size, info_json FROM media_codec_info WHERE path = ?');
    const upsertRow = db.raw.prepare(`
        INSERT INTO media_codec_info (path, mtime_ms, size, info_json, probed_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(path) DO UPDATE SET
            mtime_ms = excluded.mtime_ms,
            size = excluded.size,
            info_json = excluded.info_json,
            probed_at = excluded.probed_at
    `);
    const inflight = new Map();

    async function getInfo(filePath) {
        const inside = roots ? isInsideRoots(filePath, roots()) : isInsideRoots(filePath);
        if (!inside) return null;

        let real;
        let stat;
        try {
            real = fs.realpathSync(filePath);
            stat = fs.statSync(real);
        } catch (_) {
            return null;
        }
        if (!stat.isFile()) return null;

        const mtimeMs = Math.floor(stat.mtimeMs);
        const size = stat.size;
        const cached = selectRow.get(real);
        if (cached && cached.mtime_ms === mtimeMs && cached.size === size) {
            try {
                return JSON.parse(cached.info_json);
            } catch (_) {
                // fall through and re-probe corrupt cache row
            }
        }

        const key = `${real}:${mtimeMs}:${size}`;
        if (inflight.has(key)) return inflight.get(key);

        const job = (async () => {
            const raw = await probe(real);
            const info = parseFfprobeJson(raw, real);
            upsertRow.run(real, mtimeMs, size, JSON.stringify(info), new Date().toISOString());
            return info;
        })();
        inflight.set(key, job);
        try {
            return await job;
        } finally {
            inflight.delete(key);
        }
    }

    return { getInfo };
}

module.exports = { parseFfprobeJson, normalizeContainer, detectHdr, runFfprobe, createMediaInfoService };
