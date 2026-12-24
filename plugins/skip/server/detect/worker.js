'use strict';
// Intro detection runs here, in a short-lived low-priority process (so ffmpeg inherits the priority, the server's event loop
// stays free, and everything can be killed the moment somebody presses play). One JSON request on stdin, one answer on stdout:
//   { op: 'print', file }               -> { print: <base64> }
//   { op: 'match', files, minSeconds }  -> { results: [[id, result|null]] }   files: [{ id, episode, print: <base64> }]

const os = require('os');
const { execFile } = require('child_process');
const { fingerprint } = require('./fingerprint');
const { readAudio, SECONDS } = require('./audio');
const { detectSeason } = require('./match');
const { packPrint, unpackPrint } = require('./prints');

const duration = (file) => new Promise((resolve) => {
    execFile('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { timeout: 60000 },
        (err, stdout) => resolve(err ? 0 : Number(String(stdout).trim()) || 0));
});

/** Never past the middle of the file: end credits repeat across a season too, and are not an intro. */
const secondsToRead = (total) => (total > 0 ? Math.max(30, Math.min(SECONDS, Math.floor(total / 2))) : SECONDS);

async function run(request) {
    if (request.op === 'print') {
        const samples = await readAudio(request.file, { seconds: secondsToRead(await duration(request.file)) });
        return { print: packPrint(fingerprint(samples)).toString('base64') };
    }
    if (request.op === 'match') {
        const files = request.files.map((f) => ({ id: f.id, episode: f.episode, print: unpackPrint(Buffer.from(f.print, 'base64')) }));
        return { results: [...await detectSeason(files, { minSeconds: request.minSeconds })] };
    }
    throw new Error('bad_op');
}

if (require.main === module) {
    try { os.setPriority(os.constants.priority.PRIORITY_LOW); } catch (_) { /* not allowed: run as is */ }
    let input = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => { input += d; });
    process.stdin.on('end', () => {
        Promise.resolve()
            .then(() => run(JSON.parse(input)))
            .then((out) => process.stdout.write(JSON.stringify(out)))
            .catch((e) => {
                process.stderr.write(String(e && e.message));
                process.exitCode = 1;
            });
    });
}

module.exports = { run, secondsToRead };
