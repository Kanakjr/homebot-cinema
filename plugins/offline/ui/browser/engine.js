// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "offline", in a web browser: downloads kept by the browser itself, the way a streaming site's "Download" works.
// browserOffline() gives the same API as the Mac app's (window.cinemaDesktop.offline, version 2: add, cancel, open,
// sync, subscribe), plus what the offline page (../../page/offline.js) needs. One tab at a time does the work (a Web
// Lock): it asks the server for a copy browsers play (POST /api/offline/browser/:fileId), downloads it in a worker
// (worker.js), then saves the subtitles (as WebVTT) and the poster. Every tab sees the same list (IndexedDB, and a
// BroadcastChannel for changes). Downloads move only while a Cinema tab is open, and resume where they stopped.

const M = require('./model');
const { toVtt, decodeSubtitle } = require('./vtt');
const db = require('./db');

const CHANNEL = 'cinema-offline';
const LOCK = 'cinema-offline-runner';
const POLL_EVERY = 60 * 1000;
const POLL_GAP = 5 * 1000;
const MAX_SUBS = 8;
const ACTIVE = ['queued', 'downloading'];

/** Whether this browser can keep downloads (and is not the Mac app, which has its own). */
function supported(win) {
    const w = win || (typeof window !== 'undefined' ? window : null);
    if (!w || !w.isSecureContext || !w.navigator) return false;
    if (w.cinemaDesktop && w.cinemaDesktop.offline) return false;
    const s = w.navigator.storage;
    return !!(s && typeof s.getDirectory === 'function' && w.indexedDB && w.Worker);
}

function formatBytes(n) {
    if (!n) return '0 B';
    const u = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
    return `${(n / 1024 ** i).toFixed(i > 2 ? 1 : 0)} ${u[i]}`;
}

function canPlay(mime) {
    try {
        const v = document.createElement('video');
        if (v.canPlayType(mime)) return true;
        return !!(window.MediaSource && MediaSource.isTypeSupported && MediaSource.isTypeSupported(mime));
    } catch (_) {
        return true;
    }
}

/** JSON from this server. A lapsed Cloudflare sign-in shows up as a redirect: { kind: 'signin' }. */
async function call(method, url) {
    let res;
    try {
        res = await fetch(url, { method, redirect: 'manual', credentials: 'same-origin', cache: 'no-store', headers: { accept: 'application/json' } });
    } catch (_) {
        const err = new Error('No connection to the server');
        err.kind = 'offline';
        throw err;
    }
    if (res.type === 'opaqueredirect' || res.status === 401) {
        const err = new Error('Sign in to Cinema again');
        err.kind = 'signin';
        throw err;
    }
    let body = null;
    try { body = await res.json(); } catch (_) { /* not JSON */ }
    if (!res.ok) {
        const err = new Error((body && (body.message || body.error)) || `The server answered ${res.status}`);
        err.status = res.status;
        throw err;
    }
    return body;
}

async function videosDir() {
    const root = await navigator.storage.getDirectory();
    return root.getDirectoryHandle('videos', { create: true });
}

function createEngine() {
    const list = new Map();
    const listeners = new Set();
    const fullListeners = new Set();
    const chan = typeof BroadcastChannel === 'function' ? new BroadcastChannel(CHANNEL) : null;
    let runner = null;
    let emitTimer = null;
    let askedPersist = false;

    const emit = () => {
        emitTimer = null;
        const s = M.summaryOf(list);
        listeners.forEach((fn) => { try { fn(s); } catch (e) { console.error('[offline]', e); } });
        const all = [...list.values()];
        fullListeners.forEach((fn) => { try { fn(all); } catch (e) { console.error('[offline]', e); } });
    };
    const emitSoon = () => { if (!emitTimer) emitTimer = setTimeout(emit, 60); };

    const ready = db.items.all()
        .then((rows) => { rows.forEach((r) => { if (!list.has(r.id)) list.set(r.id, r); }); })
        .catch((e) => console.warn('[offline] could not read the download list', e))
        .then(emitSoon);

    /** Store an item (memory, IndexedDB, other tabs). `quiet`: memory and other tabs only (progress ticks). */
    function save(item, { quiet = false } = {}) {
        list.set(item.id, item);
        if (!quiet) db.items.put(item).catch(() => null);
        if (chan) chan.postMessage({ t: 'item', item });
        emitSoon();
    }

    function drop(id) {
        list.delete(id);
        db.items.del(id).catch(() => null);
        db.blobs.delPrefix(`${id}:`).catch(() => null);
        if (chan) chan.postMessage({ t: 'gone', id });
        emitSoon();
    }

    /** Persist what changed in `list` since `before` (a Map snapshot of ids) plus `ids`. */
    function commit(before, ids) {
        for (const id of before) if (!list.has(id)) drop(id);
        for (const id of new Set(ids)) if (list.has(id)) save(list.get(id));
    }

    if (chan) {
        chan.onmessage = (ev) => {
            const m = ev.data || {};
            if (m.t === 'item' && m.item) {
                list.set(m.item.id, m.item);
                emitSoon();
                if (runner) runner.changed(m.item.id);
            } else if (m.t === 'gone') {
                list.delete(m.id);
                emitSoon();
                if (runner) runner.removed(m.id);
            } else if (m.t === 'kick' && runner) {
                runner.kick();
            }
        };
    }

    const kick = () => { if (runner) runner.kick(); else if (chan) chan.postMessage({ t: 'kick' }); };

    // ---- the worker side: only in the tab holding the lock ----
    function createRunner() {
        let worker = null;
        let pending = null; // { id, resolve }
        let current = null;
        let wake = null;
        let lastPoll = 0;
        let lastSaved = 0;

        const kickNow = () => { if (wake) { const w = wake; wake = null; w(); } };
        const nap = (ms) => new Promise((r) => {
            const t = setTimeout(() => { wake = null; r(); }, ms);
            wake = () => { clearTimeout(t); r(); };
        });
        const stopped = (id) => !list.has(id) || !ACTIVE.includes(list.get(id).state);

        function getWorker() {
            if (worker) return worker;
            worker = require('./spawn').spawnWorker();
            worker.onmessage = (ev) => {
                const m = ev.data || {};
                if (m.op === 'progress' || ((m.op === 'done' || m.op === 'error') && Number.isFinite(m.got))) progress(m.id, m.got, m.op !== 'progress');
                if ((m.op === 'done' || m.op === 'error') && pending && pending.id === m.id) {
                    const p = pending;
                    pending = null;
                    p.resolve(m);
                }
            };
            return worker;
        }

        function progress(id, got, final) {
            const it = list.get(id);
            if (!it || !ACTIVE.includes(it.state)) return;
            const now = Date.now();
            const store = final || now - lastSaved > 3000;
            if (store) lastSaved = now;
            save({ ...it, bytes: got }, { quiet: !store });
        }

        /** Change an item that is still being worked on (a pause or removal from any tab wins). */
        function update(id, patch) {
            const it = list.get(id);
            if (!it || it.state === 'paused') return;
            save({ ...it, ...patch });
        }
        const fail = (id, error) => update(id, { state: 'failed', note: null, error });

        function downloadOnce(it, st) {
            return new Promise((resolve) => {
                pending = { id: it.id, resolve };
                getWorker().postMessage({ op: 'download', id: it.id, url: `/api/offline/browser/${it.fileId}/file`, etag: st.etag, size: st.size });
            });
        }

        async function pollWaiting(force) {
            const waiting = [...list.values()].filter((i) => i.state === 'waiting' && i.videoId);
            if (!waiting.length) return;
            const now = Date.now();
            if (now - lastPoll < (force ? POLL_GAP : POLL_EVERY)) return;
            lastPoll = now;
            try {
                const ids = waiting.map((i) => i.videoId).slice(0, 200).join(',');
                const answer = await call('GET', `/api/offline/videos?ids=${encodeURIComponent(ids)}`);
                const before = [...list.keys()];
                const changed = M.applyPoll(list, answer && answer.videos, Date.now());
                commit(before, changed);
                if (changed.length) kickNow();
            } catch (e) {
                if (e.kind === 'signin') waiting.forEach((i) => save({ ...i, note: 'Sign in to Cinema again to check on this' }));
            }
        }

        async function saveSubs(id) {
            const it = list.get(id);
            const langs = (it.subLangs && it.subLangs.length ? it.subLangs : ['eng']).join(',');
            const q = `langs=${encodeURIComponent(langs)}&embedded=1`;
            const answer = await call('GET', `/api/offline/subtitles/${it.fileId}?${q}`);
            const subs = [];
            for (const [n, s] of ((answer && answer.subtitles) || []).slice(0, MAX_SUBS).entries()) {
                try {
                    const res = await fetch(`/api/offline/subtitles/${it.fileId}/${s.key}?${q}`, { redirect: 'manual', credentials: 'same-origin', cache: 'no-store' });
                    if (!res.ok) continue;
                    const vtt = toVtt(decodeSubtitle(new Uint8Array(await res.arrayBuffer())));
                    if (!vtt) continue;
                    const key = `${id}:sub:${n}`;
                    await db.blobs.put(key, vtt);
                    subs.push({ key, lang: s.lang || null });
                } catch (_) { /* that one is skipped */ }
            }
            update(id, { subs });
        }

        async function savePoster(id) {
            const it = list.get(id);
            if (!it || !it.poster) return;
            const res = await fetch(it.poster, { mode: 'cors', credentials: 'omit' });
            const blob = res.ok ? await res.blob() : null;
            if (blob && /^image\//.test(blob.type) && blob.size < 4 * 1024 * 1024) {
                await db.blobs.put(`${id}:poster`, blob);
                update(id, { posterSaved: true });
            }
        }

        async function work(id) {
            current = id;
            try {
                // 1. a copy this browser can play, made on the server when needed
                let st;
                for (;;) {
                    const it = list.get(id);
                    st = await call('POST', `/api/offline/browser/${it.fileId}`);
                    if (stopped(id)) return;
                    if (st.state === 'ready') break;
                    if (st.state === 'failed') { fail(id, st.error || 'The server could not prepare this'); return; }
                    update(id, { state: 'queued', note: st.queued ? 'Waiting its turn on the server' : `Preparing on the server · ${Math.floor((st.progress || 0) * 100)}%` });
                    await nap(3000);
                    if (stopped(id)) return;
                }
                if (!canPlay(st.mime)) {
                    fail(id, `This browser can't play ${M.codecName(st.mime)} video. Safari and Chrome on a Mac can, and so can the Mac app.`);
                    return;
                }
                const it = list.get(id);
                const have = it.etag === st.etag ? it.bytes || 0 : 0;
                const est = await navigator.storage.estimate().catch(() => null);
                const short = M.spaceProblem(est, st.size - have);
                if (short) { fail(id, `Not enough space in this browser: ${formatBytes(short.needed)} needed, ${formatBytes(short.free)} free`); return; }
                update(id, { size: st.size, etag: st.etag, mime: st.mime, state: 'downloading', note: null, error: null });
                // the next one is prepared on the server meanwhile
                const next = [...list.values()].filter((i) => i.id !== id && i.state === 'queued' && i.fileId).sort((a, b) => a.addedAt - b.addedAt)[0];
                if (next) call('POST', `/api/offline/browser/${next.fileId}`).catch(() => null);

                // 2. the file, resuming after dropped connections
                let delay = 2000;
                for (;;) {
                    const r = await downloadOnce(list.get(id), st);
                    if (stopped(id) || r.kind === 'stopped') return;
                    if (r.op === 'done') break;
                    if (r.kind === 'network' || r.kind === 'busy') {
                        update(id, { note: navigator.onLine ? 'Connection lost · trying again' : 'Offline · it continues when you are back online' });
                        await nap(delay);
                        delay = Math.min(delay * 2, 60000);
                        continue;
                    }
                    if (r.kind === 'gone') { update(id, { state: 'queued', note: null }); await nap(5000); return; }
                    if (r.kind === 'signin') { update(id, { state: 'signin', note: null, error: 'Sign in to Cinema again to continue' }); return; }
                    if (r.kind === 'quota') { fail(id, 'No space left for this browser'); return; }
                    if (r.kind === 'unsupported') { fail(id, 'This browser can\'t save downloads. Use Chrome, or Safari 17 or later.'); return; }
                    fail(id, r.message || 'The download failed');
                    return;
                }

                // 3. subtitles and poster (best effort)
                update(id, { bytes: st.size, note: 'Saving subtitles' });
                await saveSubs(id).catch(() => null);
                await savePoster(id).catch(() => null);
                update(id, { state: 'done', note: null, error: null, bytes: st.size, doneAt: Date.now() });
            } catch (e) {
                if (e.kind === 'signin') update(id, { state: 'signin', note: null, error: 'Sign in to Cinema again to continue' });
                else if (e.status === 404) fail(id, 'This file is no longer on the server');
                else if (e.kind === 'offline') { update(id, { note: 'Offline · it continues when you are back online' }); await nap(15000); } else fail(id, e.message);
            } finally {
                current = null;
            }
        }

        async function loop() {
            await ready;
            const poller = setInterval(() => { pollWaiting(false); }, 15000);
            window.addEventListener('online', kickNow);
            try {
                for (;;) {
                    if (!navigator.onLine) { await nap(30000); continue; }
                    await pollWaiting(true);
                    const it = M.nextItem(list);
                    if (it && it.fileId) { await work(it.id); continue; }
                    await nap(POLL_EVERY);
                }
            } finally {
                clearInterval(poller);
            }
        }

        return {
            start: () => loop(),
            kick: () => { lastPoll = Math.min(lastPoll, Date.now() - POLL_GAP); kickNow(); },
            /** Another tab changed an item: stop its download if it is no longer wanted. */
            changed: (id) => {
                if (id === current && stopped(id) && worker) worker.postMessage({ op: 'stop', id });
                kickNow();
            },
            removed: (id) => { getWorker().postMessage({ op: 'remove', id }); kickNow(); },
            stop: (id) => { if (id === current && worker) worker.postMessage({ op: 'stop', id }); },
        };
    }

    function startRunner() {
        const run = () => { runner = createRunner(); return runner.start(); };
        if (navigator.locks && typeof navigator.locks.request === 'function') navigator.locks.request(LOCK, run).catch(() => null);
        else run();
    }
    startRunner();

    async function removeFile(id) {
        if (runner) { runner.removed(id); return; }
        try { await (await videosDir()).removeEntry(`${id}.mp4`); } catch (_) { /* the working tab removes it */ }
    }

    const api = {
        version: 2,
        kind: 'browser',
        add(entries) {
            ready.then(() => {
                const before = [...list.keys()];
                const ids = M.addItems(list, entries, Date.now());
                commit(before, ids);
                kick();
            });
            const s = navigator.storage;
            if (!askedPersist && s && typeof s.persist === 'function' && typeof s.persisted === 'function') {
                askedPersist = true;
                s.persisted().then((p) => (p ? null : s.persist())).catch(() => null);
            }
        },
        cancel(id) { api.remove(id); },
        remove(id) {
            ready.then(() => { drop(id); removeFile(id); });
        },
        pause(id) {
            const it = list.get(id);
            if (!it || !ACTIVE.includes(it.state)) return;
            save({ ...it, state: 'paused', note: null });
            if (runner) runner.changed(id);
        },
        resume(id) {
            const it = list.get(id);
            if (!it || !['paused', 'failed', 'signin'].includes(it.state)) return;
            save({ ...it, state: it.fileId ? 'queued' : 'waiting', error: null, note: it.fileId ? null : 'Asking the server…', missingSince: null });
            kick();
        },
        open() {
            if (!/\/offline\.html$/.test(window.location.pathname)) window.location.assign('/offline.html');
        },
        sync() { kick(); },
        subscribe(cb) {
            listeners.add(cb);
            ready.then(() => cb(M.summaryOf(list)));
            return () => listeners.delete(cb);
        },
        /** Every item with all its fields, on every change (the offline page). */
        watch(cb) {
            fullListeners.add(cb);
            ready.then(() => cb([...list.values()]));
            return () => fullListeners.delete(cb);
        },
        ready: () => ready,
        get: (id) => list.get(id) || null,
        /** A URL for a finished video (revoke it when done), or null when the browser no longer has the file. */
        async videoUrl(id) {
            try {
                const fh = await (await videosDir()).getFileHandle(`${id}.mp4`);
                return URL.createObjectURL(await fh.getFile());
            } catch (_) {
                return null;
            }
        },
        /** Finished items whose file the browser has cleared (storage pressure, or Safari's 7-day rule): marked failed. */
        async checkFiles() {
            await ready;
            let dir;
            try { dir = await videosDir(); } catch (_) { return; }
            for (const it of [...list.values()].filter((i) => i.state === 'done')) {
                try { await dir.getFileHandle(`${it.id}.mp4`); } catch (_) {
                    save({ ...it, state: 'failed', bytes: 0, error: 'The browser cleared this download. Download it again.' });
                }
            }
        },
        /** [{ lang, url }] for a finished item's subtitles (revoke the URLs when done). */
        async subtitles(id) {
            const it = list.get(id);
            const out = [];
            for (const s of (it && it.subs) || []) {
                const vtt = await db.blobs.get(s.key).catch(() => null);
                if (vtt) out.push({ lang: s.lang, url: URL.createObjectURL(new Blob([vtt], { type: 'text/vtt' })) });
            }
            return out;
        },
        async posterUrl(id) {
            const blob = await db.blobs.get(`${id}:poster`).catch(() => null);
            return blob ? URL.createObjectURL(blob) : null;
        },
        savePosition(id, position, duration) {
            const it = list.get(id);
            if (!it) return;
            save({ ...it, position, duration, watched: duration > 0 && position / duration > 0.9, playedAt: Date.now() });
        },
        async storage() {
            const s = navigator.storage;
            const [est, persisted] = await Promise.all([s.estimate().catch(() => null), s.persisted ? s.persisted().catch(() => false) : false]);
            return { usage: est ? est.usage : 0, quota: est ? est.quota : 0, persisted };
        },
        persist: () => (navigator.storage.persist ? navigator.storage.persist() : Promise.resolve(false)),
    };
    return { api };
}

let engine = null;

/** The browser's download API (the Mac app's shape), or null where downloads can't be kept (or in the Mac app). */
function browserOffline() {
    if (engine) return engine.api;
    if (!supported()) return null;
    engine = createEngine();
    return engine.api;
}

module.exports = { browserOffline, supported, formatBytes, canPlay };
