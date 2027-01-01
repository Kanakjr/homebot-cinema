'use strict';
// Plugin "skip": Skip intro / recap / credits in the player.
//   GET /api/skip/segments?videoId=tt0944947:1:2[&file=lf_12] -> { segments: [{ type, start, end, source }] } (seconds)
// Sources, best first: chapter markers in the server file (file=lf_<library file id>), then IntroDB by IMDb id.
// The UI (ui/) shows the buttons, auto-skips when the profile asks for it, and tells the player when the credits start.

const { parseVideoId, mergeSegments, libraryFileId } = require('./segments');
const { createIntroDb, createChapterReader } = require('./sources');
const { createDetector, MIGRATION } = require('./detect/scheduler');

const DEFAULT_INTRODB_URL = 'https://api.introdb.app';
const DETECT_EVERY_MS = 60 * 1000;

function register(ctx, { fetchImpl, chapterReader, detectorOptions, detectEveryMs = DETECT_EVERY_MS } = {}) {
    ctx.db.migrate([
        `CREATE TABLE skip_segments (
            key TEXT PRIMARY KEY,
            segments_json TEXT NOT NULL,
            fetched_at INTEGER NOT NULL
        )`,
        MIGRATION,
    ]);

    // SKIP_INTRODB_URL=off (or none) keeps every lookup on this machine: only chapter markers are used
    const url = ctx.config.get('SKIP_INTRODB_URL', DEFAULT_INTRODB_URL);
    const introDb = /^(off|none|0|false)$/i.test(url) ? null : createIntroDb({ baseUrl: url, raw: ctx.db.raw, fetchImpl });
    const chapters = chapterReader || createChapterReader({ log: ctx.log });
    const library = ctx.services.library;

    // Intros found by comparing the episodes' audio (server/detect/). Off unless SKIP_DETECT is set.
    let detector = null;
    const activity = ctx.services.activity;
    if (ctx.config.bool('SKIP_DETECT') && library && activity) {
        detector = createDetector({
            raw: ctx.db.raw, library, isInsideRoots: ctx.sdk.isInsideRoots, busy: () => activity.busy(), log: ctx.log,
            perDay: ctx.config.int('SKIP_DETECT_PER_DAY', 40), minSeconds: Math.max(10, ctx.config.int('SKIP_DETECT_MIN_SECONDS', 10)),
            ...detectorOptions,
        });
        if (detectEveryMs > 0) {
            const timer = setInterval(() => {
                detector.tick().catch((e) => ctx.log.warn(`intro detection failed: ${e.message}`));
            }, detectEveryMs);
            timer.unref();
        }
        ctx.app.get('/api/skip/detect', ctx.auth.requireAdmin, (_req, res) => res.json(detector.status()));
    }

    // A detected intro only fills a gap: never when published times have an intro, or overlap what was detected.
    async function withDetected(segments, fileParam) {
        if (!detector || !fileParam || segments.some((s) => s.type === 'intro')) return segments;
        const hit = await detector.segmentFor(libraryFileId(fileParam));
        if (!hit || segments.some((s) => s.start < hit.end && s.end > hit.start)) return segments;
        return [...segments, hit].sort((a, b) => a.start - b.start);
    }

    async function fileSegments(fileParam) {
        if (fileParam === undefined || fileParam === '') return [];
        if (!/^lf_\d{1,12}$/.test(String(fileParam))) return null; // bad input
        const p = library && typeof library.filePath === 'function' ? library.filePath(libraryFileId(fileParam)) : null;
        if (!p || !ctx.sdk.isInsideRoots(p)) return [];
        return chapters.read(p);
    }

    // One lookup for the route and for other plugins (the HomeBot companion bridge shows SKIP INTRO on its board).
    // Returns null for bad input, else { segments, introdb }.
    async function lookup(rawId, file) {
        const id = rawId === undefined || rawId === '' ? null : parseVideoId(rawId);
        if (rawId && !id) return null;
        const fromFile = await fileSegments(file);
        if (fromFile === null) return null;
        let fromDb = [];
        let introdb = introDb ? 'none' : 'off';
        if (id && introDb) {
            try {
                const r = await introDb.lookup(id);
                fromDb = r.segments;
                introdb = r.segments.length ? 'found' : 'none';
            } catch (e) {
                introdb = 'error';
                ctx.log.warn(`IntroDB lookup failed for ${rawId}: ${e.message}`);
            }
        }
        return { segments: await withDetected(mergeSegments(fromFile, fromDb), file), introdb };
    }

    ctx.app.get('/api/skip/segments', async (req, res) => {
        res.set('Cache-Control', 'private, no-store');
        // ?videoId[toString]=1 parses to an object that throws on String(): in an async handler that stops the whole server
        if ([req.query.videoId, req.query.file].some((v) => v !== undefined && typeof v !== 'string')) return res.status(400).json({ error: 'bad_query' });
        const rawId = req.query.videoId;
        if (rawId !== undefined && rawId !== '' && !parseVideoId(rawId)) return res.status(400).json({ error: 'bad_video_id' });
        const r = await lookup(rawId, req.query.file);
        if (!r) return res.status(400).json({ error: 'bad_file' });
        res.json(r);
    });

    // Export for other plugins: ctx.plugins.get('skip').segments('tt0944947:1:2') -> { segments, introdb } | null
    return { segments: (videoId, file) => lookup(videoId, file) };
}

module.exports = { register, DEFAULT_INTRODB_URL };
