// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "offline", in a web browser: the download worker. It writes one video at a time into the origin private file
// system (OPFS, videos/<id>.mp4) through a sync access handle: the only write API both Safari and Chrome have.
// A dropped connection resumes from what is on disk (Range), unless the server's copy changed meanwhile (If-Range: the
// server then sends the whole file and it starts over). Messages in: download { id, url, etag, size }, stop { id },
// remove { id }. Out: progress { id, got }, done { id, got }, error { id, kind, message, got }, removed { id }.

const FLUSH_EVERY = 32 * 1024 * 1024;
let current = null; // { id, controller }

const post = (m) => self.postMessage(m);

async function videosDir() {
    const root = await navigator.storage.getDirectory();
    return root.getDirectoryHandle('videos', { create: true });
}

function fail(kind, message) {
    const e = new Error(message || kind);
    e.kind = kind;
    return e;
}

async function download({ id, url, etag, size }) {
    const controller = new AbortController();
    current = { id, controller };
    let handle = null;
    let got = 0;
    try {
        const dir = await videosDir();
        const fh = await dir.getFileHandle(`${id}.mp4`, { create: true });
        if (typeof fh.createSyncAccessHandle !== 'function') throw fail('unsupported', 'This browser cannot save downloads');
        handle = await fh.createSyncAccessHandle();
        got = handle.getSize();
        if (got > size) { handle.truncate(0); got = 0; }
        if (size > 0 && got === size) return post({ op: 'done', id, got });
        const headers = got > 0 ? { Range: `bytes=${got}-`, 'If-Range': etag } : {};
        const res = await fetch(url, { headers, signal: controller.signal, redirect: 'manual', cache: 'no-store', credentials: 'same-origin' });
        if (res.type === 'opaqueredirect' || res.status === 401 || res.status === 403) throw fail('signin', 'Sign in to Cinema again');
        if (res.status === 404) throw fail('gone', 'The server has no copy of this right now');
        if (res.status === 200) {
            if (got > 0) { handle.truncate(0); got = 0; } // the server's copy changed: start over
        } else if (res.status !== 206) {
            throw fail('http', `The server answered ${res.status}`);
        }
        post({ op: 'progress', id, got });
        const reader = res.body.getReader();
        let unflushed = 0;
        let lastPost = Date.now();
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            let off = 0;
            while (off < value.byteLength) {
                const n = handle.write(value.subarray(off), { at: got + off });
                if (!(n > 0)) throw fail('quota', 'No space left for this browser');
                off += n;
            }
            got += value.byteLength;
            unflushed += value.byteLength;
            if (unflushed >= FLUSH_EVERY) { handle.flush(); unflushed = 0; }
            if (Date.now() - lastPost > 400) { post({ op: 'progress', id, got }); lastPost = Date.now(); }
        }
        handle.flush();
        if (got !== size) throw fail('network', 'The connection dropped');
        return post({ op: 'done', id, got });
    } catch (e) {
        let kind = e.kind;
        if (!kind) {
            if (e.name === 'AbortError') kind = 'stopped';
            else if (e.name === 'QuotaExceededError') kind = 'quota';
            else if (e.name === 'NoModificationAllowedError' || e.name === 'InvalidStateError') kind = 'busy';
            else if (e.name === 'NotSupportedError' || e.name === 'SecurityError') kind = 'unsupported';
            else kind = 'network';
        }
        if (handle) { try { handle.flush(); got = handle.getSize(); } catch (_) { /* closed */ } }
        return post({ op: 'error', id, kind, message: e.message, got });
    } finally {
        if (handle) { try { handle.close(); } catch (_) { /* closed */ } }
        current = null;
    }
}

async function remove(id) {
    try {
        const dir = await videosDir();
        await dir.removeEntry(`${id}.mp4`);
    } catch (_) { /* not there */ }
    post({ op: 'removed', id });
}

self.onmessage = (ev) => {
    const m = ev.data || {};
    if (m.op === 'download') download(m);
    else if (m.op === 'stop' && current && current.id === m.id) current.controller.abort();
    else if (m.op === 'remove') {
        if (current && current.id === m.id) {
            const was = current;
            was.controller.abort();
            // the handle closes as the download ends; then the file can go
            const wait = () => (current === was ? setTimeout(wait, 50) : remove(m.id));
            wait();
        } else remove(m.id);
    }
};
