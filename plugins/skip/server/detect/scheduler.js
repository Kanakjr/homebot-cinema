'use strict';
// Intro detection, the background job: one file at a time, one season at a time, only while nothing plays or converts, with a
// daily limit. Everything it learns is in SQLite, so it carries on where it stopped. Media files are only read.

const fs = require('fs');
const path = require('path');
const { startWorker } = require('./runner');

const MIN_EPISODES = 3; // an intro needs two other episodes that agree
const VERSION = 1; // bump when the method changes: seasons are matched again
const VIDEO_RE = /\.(mkv|mp4|m4v|avi|mov|ts|webm)$/i;
const WRITING_MS = 3 * 60 * 1000; // a video in a library folder changed this recently: a download or conversion is going on

const MIGRATION = `
    CREATE TABLE skip_detect_prints (
        file_id INTEGER PRIMARY KEY,
        stamp TEXT NOT NULL,
        print BLOB,
        made_at INTEGER NOT NULL
    );
    CREATE TABLE skip_detected (
        file_id INTEGER PRIMARY KEY,
        stamp TEXT NOT NULL,
        start_sec REAL NOT NULL,
        end_sec REAL NOT NULL,
        confidence REAL NOT NULL,
        support INTEGER NOT NULL
    );
    CREATE TABLE skip_detect_seasons (
        key TEXT PRIMARY KEY,
        signature TEXT NOT NULL
    );
`;

const stampOf = (st) => `${st.size}:${Math.round(st.mtimeMs)}`;
const under = (file, root) => file === root || file.startsWith(root.replace(/\/*$/, '/'));

function createDetector({
    raw, library, isInsideRoots, busy, log, perDay = 40, minSeconds, now = Date.now,
    start = startWorker, watchMs = 2000, fsImpl = fs.promises,
}) {
    const getPrint = raw.prepare('SELECT stamp, print FROM skip_detect_prints WHERE file_id = ?');
    const putPrint = raw.prepare(`INSERT INTO skip_detect_prints (file_id, stamp, print, made_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(file_id) DO UPDATE SET stamp = excluded.stamp, print = excluded.print, made_at = excluded.made_at`);
    const madeSince = raw.prepare('SELECT COUNT(*) AS n FROM skip_detect_prints WHERE made_at >= ?');
    const getSeason = raw.prepare('SELECT signature FROM skip_detect_seasons WHERE key = ?');
    const putSeason = raw.prepare(`INSERT INTO skip_detect_seasons (key, signature) VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET signature = excluded.signature`);
    const getResult = raw.prepare('SELECT stamp, start_sec, end_sec, confidence FROM skip_detected WHERE file_id = ?');
    const putResult = raw.prepare(`INSERT INTO skip_detected (file_id, stamp, start_sec, end_sec, confidence, support) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(file_id) DO UPDATE SET stamp = excluded.stamp, start_sec = excluded.start_sec, end_sec = excluded.end_sec,
        confidence = excluded.confidence, support = excluded.support`);
    const dropResult = raw.prepare('DELETE FROM skip_detected WHERE file_id = ?');

    let running = false;
    let stopped = false;
    let current = null; // the worker now running

    /** Library seasons with enough episodes, newest first: [{ key, files: [{ id, episode, addedAt }] }]. */
    function seasons() {
        const bySeason = new Map();
        for (const row of library.list({ type: 'series' }).items) {
            const item = library.get(row.id);
            for (const s of (item && item.seasons) || []) {
                if (!(s.season > 0)) continue; // specials have no common intro
                const key = `${item.imdbId || `item${item.id}`}:${s.season}`;
                const files = bySeason.get(key) || [];
                for (const ep of s.episodes) {
                    if (ep.episode === null || ep.episode === undefined) continue;
                    for (const f of ep.files) files.push({ id: f.id, episode: ep.episode, addedAt: f.addedAt || '' });
                }
                bySeason.set(key, files);
            }
        }
        const newest = (files) => files.reduce((m, f) => (f.addedAt > m ? f.addedAt : m), '');
        return [...bySeason]
            .map(([key, files]) => ({ key, files: files.sort((a, b) => a.episode - b.episode || a.id - b.id) }))
            .filter((s) => new Set(s.files.map((f) => f.episode)).size >= MIN_EPISODES)
            .sort((a, b) => newest(b.files).localeCompare(newest(a.files)));
    }

    const coldRoots = () => (typeof library.coldRootList === 'function' ? library.coldRootList() : []);

    /** The files that can be read now: on a local folder (cold storage would be downloaded), inside the media roots. */
    async function readable(files) {
        const cold = coldRoots();
        const out = [];
        for (const f of files) {
            const file = library.filePath(f.id);
            if (!file || !path.isAbsolute(file) || cold.some((r) => under(file, r)) || !isInsideRoots(file)) continue;
            try {
                out.push({ ...f, path: file, stamp: stampOf(await fsImpl.stat(file)) });
            } catch (_) { /* gone or offline */ }
        }
        return out;
    }

    /** Every local folder that holds a library file, movies and other shows included. */
    function libraryDirs() {
        const cold = coldRoots();
        const dirs = new Set();
        for (const row of library.list({}).items) {
            const item = library.get(row.id);
            if (!item) continue;
            const files = item.files || [...item.seasons.flatMap((s) => s.episodes.flatMap((e) => e.files)), ...(item.extras || [])];
            for (const f of files) {
                const file = library.filePath(f.id);
                if (file && !cold.some((r) => under(file, r))) dirs.add(path.dirname(file));
            }
        }
        return [...dirs];
    }

    /** Whether a video in these folders is being written: downloads, HandBrake (name.tmp.mp4 beside the source) and the like. */
    async function beingWritten(dirs) {
        for (const dir of dirs) {
            let names = [];
            try { names = await fsImpl.readdir(dir); } catch (_) { continue; }
            for (const name of names) {
                if (!VIDEO_RE.test(name)) continue;
                try {
                    if (now() - (await fsImpl.stat(path.join(dir, name))).mtimeMs < WRITING_MS) return true;
                } catch (_) { /* renamed meanwhile */ }
            }
        }
        return false;
    }

    /** Runs one worker request, stopping it as soon as the server gets busy. */
    async function work(request) {
        current = start(request);
        const watch = setInterval(() => { if (current && busy()) current.stop(); }, watchMs);
        try {
            return await current.done;
        } finally {
            clearInterval(watch);
            current = null;
        }
    }

    const midnight = () => new Date(now()).setHours(0, 0, 0, 0);
    const madeToday = () => madeSince.get(midnight()).n;
    const havePrint = (f) => {
        const row = getPrint.get(f.id);
        return row && row.stamp === f.stamp ? row : null;
    };

    async function doSeason(season) {
        const files = await readable(season.files);
        if (new Set(files.map((f) => f.episode)).size < MIN_EPISODES) return 'skipped';
        const signature = `${VERSION}:${minSeconds}:${files.map((f) => `${f.id}=${f.stamp}`).join(',')}`;
        const done = getSeason.get(season.key);
        if (done && done.signature === signature) return 'skipped';
        const dirs = libraryDirs();
        if (await beingWritten(dirs)) return 'busy';

        for (const f of files) {
            if (havePrint(f)) continue;
            if (stopped || busy()) return 'busy';
            if (madeToday() >= perDay) return 'limit';
            if (await beingWritten(dirs)) return 'busy'; // a conversion may have started since the last file
            let print = null;
            try {
                print = Buffer.from((await work({ op: 'print', file: f.path })).print, 'base64');
            } catch (e) {
                if (e.stopped) return 'busy';
                if (/spawn ff\w+ ENOENT/.test(e.message)) throw e; // no ffmpeg here: not the file's fault
                log.warn(`intro detection: could not read the audio of file ${f.id}`); // not tried again until it changes
            }
            putPrint.run(f.id, f.stamp, print, now());
        }

        const usable = files.map((f) => ({ ...f, row: havePrint(f) })).filter((f) => f.row && f.row.print);
        let results = [];
        if (usable.length) {
            if (stopped || busy()) return 'busy';
            try {
                const request = usable.map((f) => ({ id: f.id, episode: f.episode, print: Buffer.from(f.row.print).toString('base64') }));
                results = (await work({ op: 'match', files: request, minSeconds })).results;
            } catch (e) {
                if (e.stopped) return 'busy';
                throw e;
            }
        }
        const found = new Map(results);
        let count = 0;
        for (const f of files) {
            const hit = found.get(f.id);
            if (hit) {
                putResult.run(f.id, f.stamp, hit.start, hit.end, hit.confidence, hit.support);
                count++;
            } else {
                dropResult.run(f.id);
            }
        }
        putSeason.run(season.key, signature);
        log.info(`intro detection: a season of ${files.length} files done, intro found in ${count}`);
        return 'done';
    }

    /** One step: at most one season. -> 'busy' | 'limit' | 'done' | 'idle' | 'running' */
    async function tick() {
        if (running || stopped) return 'running';
        if (busy()) return 'busy';
        running = true;
        try {
            for (const season of seasons()) {
                const r = await doSeason(season);
                if (r !== 'skipped') return r;
            }
            return 'idle';
        } finally {
            running = false;
        }
    }

    /** The detected intro of a library file, only while the file is the one that was analysed. */
    async function segmentFor(fileId) {
        const row = getResult.get(fileId);
        const file = row && library.filePath(fileId);
        if (!file) return null;
        try {
            if (stampOf(await fsImpl.stat(file)) !== row.stamp) return null;
        } catch (_) {
            return null;
        }
        return { type: 'intro', start: row.start_sec, end: row.end_sec, source: 'detected', confidence: row.confidence };
    }

    function status() {
        const n = (sql) => raw.prepare(sql).get().n;
        return {
            busy: busy(),
            analysedToday: madeToday(),
            perDay,
            seasonsDone: n('SELECT COUNT(*) AS n FROM skip_detect_seasons'),
            filesWithIntro: n('SELECT COUNT(*) AS n FROM skip_detected'),
        };
    }

    function stop() {
        stopped = true;
        if (current) current.stop();
    }

    return { tick, segmentFor, status, seasons, stop };
}

module.exports = { createDetector, MIGRATION, MIN_EPISODES };
