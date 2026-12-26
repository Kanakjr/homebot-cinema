'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createStagingService } = require('../server/staging');

test('plans and hardlinks staged movie while skipping junk and preserving subtitles', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'torrents-stage-'));
    const origRoots = process.env.MEDIA_ROOTS;
    try {
        const stagingDir = path.join(tmp, 'staging');
        const moviesDir = path.join(tmp, 'Movies');
        const tvDir = path.join(tmp, 'TV');
        const releaseDir = path.join(stagingDir, 'Example.Movie.2026.1080p.WEB-DL');
        fs.mkdirSync(releaseDir, { recursive: true });
        fs.mkdirSync(moviesDir, { recursive: true });
        fs.mkdirSync(tvDir, { recursive: true });
        process.env.MEDIA_ROOTS = `${stagingDir}:${moviesDir}:${tvDir}`;

        const vid = path.join(releaseDir, 'Example.Movie.2026.1080p.WEB-DL.x264.mkv');
        const sub = path.join(releaseDir, 'Example.Movie.2026.en.srt');
        const junk = path.join(releaseDir, 'READ_ME.txt');
        const sample = path.join(releaseDir, 'sample.mkv');
        fs.writeFileSync(vid, 'video-bytes');
        fs.writeFileSync(sub, 'sub-bytes');
        fs.writeFileSync(junk, 'junk');
        fs.writeFileSync(sample, 'sample');

        const downloadsManager = {
            downloads: {
                dl_1: {
                    id: 'dl_1',
                    title: 'Example Movie',
                    type: 'movie',
                    year: 2026,
                    status: 'completed',
                    downloadDir: stagingDir,
                    filePath: vid,
                    isPack: false,
                },
            },
            saveDownloads: () => true,
        };
        const settings = { get: () => ({ stagingDir, moviesDir, tvDir, organizeMode: 'preview' }) };
        let scanned = 0;
        const svc = createStagingService({
            downloadsManager,
            library: { scan: () => { scanned++; } },
            settings,
        });

        const plan = svc.planStaged();
        assert.equal(plan.items.length, 1);
        assert.equal(plan.items[0].moves.length, 2);
        assert.equal(plan.items[0].junk.length, 2);

        const res = svc.organize({ modeOverride: 'hardlink' });
        assert.equal(res.movedTotal, 2);
        // Hardlink preserves staged original for seeding.
        assert.ok(fs.existsSync(vid));
        const destVid = path.join(moviesDir, 'Example Movie (2026)', 'Example Movie (2026) (1080p WEB-DL x264).mkv');
        const destSub = path.join(moviesDir, 'Example Movie (2026)', 'Subs', 'Example.Movie.2026.en.srt');
        assert.ok(fs.existsSync(destVid));
        assert.ok(fs.existsSync(destSub));
        assert.ok(downloadsManager.downloads.dl_1.organizedAt);

        // Move mode cleans junk too.
        const releaseDir2 = path.join(stagingDir, 'Second.Film.2026');
        fs.mkdirSync(releaseDir2, { recursive: true });
        const vid2 = path.join(releaseDir2, 'Second.Film.2026.720p.WEB-DL.mkv');
        const nfo2 = path.join(releaseDir2, 'info.nfo');
        fs.writeFileSync(vid2, 'video2');
        fs.writeFileSync(nfo2, 'nfo');
        downloadsManager.downloads.dl_2 = {
            id: 'dl_2', title: 'Second Film', type: 'movie', year: 2026,
            status: 'completed', downloadDir: stagingDir, filePath: vid2, isPack: false,
        };
        const moveRes = svc.organize({ ids: ['dl_2'], modeOverride: 'move' });
        assert.equal(moveRes.movedTotal, 1);
        assert.equal(fs.existsSync(vid2), false);
        assert.equal(fs.existsSync(nfo2), false);
        assert.ok(fs.existsSync(path.join(moviesDir, 'Second Film (2026)', 'Second Film (2026) (720p WEB-DL).mkv')));
        assert.equal(scanned, 0); // scan scheduled async via setTimeout
    } finally {
        if (origRoots === undefined) delete process.env.MEDIA_ROOTS;
        else process.env.MEDIA_ROOTS = origRoots;
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});
