'use strict';
// Starts worker.js for one request, in its own process group so that stopping it also stops its ffmpeg.

const path = require('path');
const { spawn } = require('child_process');

const WORKER = path.join(__dirname, 'worker.js');

/** -> { done: Promise<answer>, stop() }. done rejects with e.stopped = true after stop(). */
function startWorker(request, { timeoutMs = 15 * 60 * 1000, spawnImpl = spawn } = {}) {
    const proc = spawnImpl(process.execPath, ['--max-old-space-size=160', WORKER], { detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stopped = false;
    const kill = () => {
        try { process.kill(-proc.pid, 'SIGKILL'); } catch (_) { proc.kill('SIGKILL'); }
    };
    const done = new Promise((resolve, reject) => {
        let out = '';
        let err = '';
        const timer = setTimeout(kill, timeoutMs);
        proc.stdout.setEncoding('utf8');
        proc.stdout.on('data', (d) => { out += d; });
        proc.stderr.on('data', (d) => { err = (err + d).slice(-200); });
        proc.stdin.on('error', () => undefined); // it died before reading: 'close' reports it
        proc.on('error', (e) => { clearTimeout(timer); reject(e); });
        proc.on('close', (code) => {
            clearTimeout(timer);
            if (stopped) return reject(Object.assign(new Error('stopped'), { stopped: true }));
            if (code !== 0) return reject(new Error(err || `worker_exit_${code}`));
            try { resolve(JSON.parse(out)); } catch (e) { reject(e); }
        });
        proc.stdin.end(JSON.stringify(request));
    });
    return { done, stop: () => { stopped = true; kill(); } };
}

module.exports = { startWorker };
