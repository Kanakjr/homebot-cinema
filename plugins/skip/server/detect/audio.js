'use strict';
// Intro detection: the first minutes of a file's audio as low-rate mono PCM, piped from ffmpeg (nothing is written to disk).

const { spawn } = require('child_process');
const { RATE } = require('./fingerprint');

const SECONDS = 720; // intros start within the first 12 minutes, cold opens and recaps included

/** -> Int16Array. file must be an absolute path (so it is never read as an option or a URL). */
function readAudio(file, { seconds = SECONDS, start = 0, spawnImpl = spawn, timeoutMs = 10 * 60 * 1000 } = {}) {
    return new Promise((resolve, reject) => {
        const args = ['-nostdin', '-v', 'error', '-threads', '1', ...(start ? ['-ss', String(start)] : []), '-t', String(seconds),
            '-i', file, '-map', '0:a:0', '-vn', '-sn', '-dn', '-ac', '1', '-ar', String(RATE), '-f', 's16le', 'pipe:1'];
        const proc = spawnImpl('ffmpeg', args, { stdio: ['ignore', 'pipe', 'ignore'] });
        const out = Buffer.alloc(seconds * RATE * 2);
        let length = 0;
        const timer = setTimeout(() => proc.kill('SIGKILL'), timeoutMs);
        proc.stdout.on('data', (chunk) => { length += chunk.copy(out, length); });
        proc.on('error', (e) => { clearTimeout(timer); reject(e); });
        proc.on('close', (code) => {
            clearTimeout(timer);
            if (code !== 0) return reject(new Error(`ffmpeg_exit_${code}`));
            resolve(new Int16Array(out.buffer, out.byteOffset, length >> 1));
        });
    });
}

module.exports = { readAudio, SECONDS };
