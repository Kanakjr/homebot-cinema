'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createStagingService } = require('../server/staging');
const DownloadsManager = require('../../../server/downloads_manager');

test('plans and hardlinks staged movie while skipping junk and preserving subtitles', async () => {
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

        const res = await svc.organize({ modeOverride: 'hardlink' });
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
        const moveRes = await svc.organize({ ids: ['dl_2'], modeOverride: 'move' });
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

const moveFixture = (t, record) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'torrents-stage-'));
    const origRoots = process.env.MEDIA_ROOTS;
    t.after(() => {
        if (origRoots === undefined) delete process.env.MEDIA_ROOTS;
        else process.env.MEDIA_ROOTS = origRoots;
        fs.rmSync(tmp, { recursive: true, force: true });
    });
    const real = fs.realpathSync(tmp);
    const dirs = { stagingDir: path.join(real, 'staging'), moviesDir: path.join(real, 'Movies'), tvDir: path.join(real, 'TV') };
    Object.values(dirs).forEach((d) => fs.mkdirSync(d, { recursive: true }));
    process.env.MEDIA_ROOTS = Object.values(dirs).join(':');
    const release = path.join(dirs.stagingDir, 'Release.2026');
    fs.mkdirSync(release);
    const put = (rel, size) => {
        const file = path.join(release, rel);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, 'x');
        if (size) fs.truncateSync(file, size);
        return file;
    };
    const svc = (filePath) => createStagingService({
        downloadsManager: { downloads: { d: { id: 'd', type: 'movie', year: 2026, status: 'completed', downloadDir: dirs.stagingDir, filePath, ...record } } },
        settings: { get: () => ({ ...dirs, organizeMode: 'move' }) },
    });
    return { ...dirs, release, put, svc };
};

test('move mode keeps a staged file whose target already exists', async (t) => {
    const f = moveFixture(t, { title: 'A Film' });
    const vid = f.put('A.Film.2026.720p.mkv');
    const art = f.put('Art/cover.jpg');
    f.put('Empty/info.nfo');
    const existing = path.join(f.moviesDir, 'A Film (2026)', 'A Film (2026) (720p).mkv');
    fs.mkdirSync(path.dirname(existing), { recursive: true });
    fs.writeFileSync(existing, 'old');

    const res = await f.svc(vid).organize();
    assert.equal(res.movedTotal, 0);
    assert.ok(fs.existsSync(vid));
    assert.ok(fs.existsSync(art));
    assert.equal(fs.existsSync(path.join(f.release, 'Empty')), false);
    assert.equal(fs.readFileSync(existing, 'utf8'), 'old');
});

test('a film with "sample" in its name is not deleted as a release sample', async (t) => {
    const f = moveFixture(t, { title: 'Free Sample' });
    const vid = f.put('Free.Sample.2026.720p.mkv', 300 * 1024 * 1024);
    const sub = f.put('Free.Sample.2026.en.srt');
    const res = await f.svc(vid).organize();
    assert.equal(res.movedTotal, 2);
    assert.deepEqual(res.results[0].junkRemoved, []);
    assert.equal(fs.existsSync(sub), false);
    assert.ok(fs.existsSync(path.join(f.moviesDir, 'Free Sample (2026)', 'Subs', 'Free.Sample.2026.en.srt')));
    assert.ok(fs.existsSync(path.join(f.moviesDir, 'Free Sample (2026)', 'Free Sample (2026) (720p).mkv')));
});

// staging and the library on different drives
const otherDrive = (t) => {
    const fail = () => { throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' }); };
    const { renameSync, linkSync } = fs;
    t.mock.method(fs, 'renameSync', (from, to) => (from.includes(`${path.sep}staging${path.sep}`) ? fail() : renameSync(from, to)));
    t.mock.method(fs, 'linkSync', (from, to) => (from.includes(`${path.sep}staging${path.sep}`) ? fail() : linkSync(from, to)));
};

for (const [what, copy] of [
    ['fails midway', async (_from, to) => { fs.writeFileSync(to, ''); throw new Error('ENOSPC'); }],
    ['comes out short', async (_from, to) => { fs.writeFileSync(to, ''); }],
]) {
    test(`a copy to another drive that ${what} leaves no target and keeps the source`, async (t) => {
        const f = moveFixture(t, { title: 'A Film' });
        const vid = f.put('A.Film.2026.mkv', 1000);
        const target = path.join(f.moviesDir, 'A Film (2026)');
        otherDrive(t);
        const broken = t.mock.method(fs.promises, 'copyFile', copy);
        const res = await f.svc(vid).organize();
        assert.equal(res.movedTotal, 0);
        assert.equal(res.results[0].errors.length, 1);
        assert.ok(fs.existsSync(vid));
        assert.deepEqual(fs.readdirSync(target), []);
        broken.mock.restore();
        assert.equal((await f.svc(vid).organize()).movedTotal, 1);
        assert.deepEqual(fs.readdirSync(target), ['A Film (2026).mkv']);
        assert.equal(fs.statSync(path.join(target, 'A Film (2026).mkv')).size, 1000);
        assert.equal(fs.existsSync(vid), false);
    });
}

test('copying does not block the server, and a second run waits its turn', async (t) => {
    const f = moveFixture(t, { title: 'A Film' });
    const vid = f.put('A.Film.2026.mkv', 10);
    otherDrive(t);
    let release;
    const { copyFile } = fs.promises;
    t.mock.method(fs.promises, 'copyFile', async (...a) => { await new Promise((r) => { release = r; }); return copyFile(...a); });
    const svc = f.svc(vid);
    const first = svc.organize();
    await new Promise((r) => setTimeout(r, 20));
    await assert.rejects(async () => svc.organize(), { message: 'already_running', status: 409 });
    release();
    assert.equal((await first).movedTotal, 1);
});

for (const held of [true, false]) {
    test(`after a move the download record points at the new file (torrent ${held ? 'still in' : 'gone from'} Transmission)`, async (t) => {
        const f = moveFixture(t, {});
        const vid = f.put('A.Film.2026.mp4');
        const manager = new DownloadsManager(path.join(f.stagingDir, '..', 'data'));
        manager.discoverLocalLibrary = () => [];
        const torrents = [{ id: 1, hashString: 'aaa', status: 6, percentDone: 1, downloadDir: f.stagingDir, files: [{ name: 'Release.2026/A.Film.2026.mp4' }] }];
        manager.transmission = { getTorrents: async () => (held ? torrents : []) };
        manager.downloads.d = { id: 'd', hashString: 'aaa', torrentId: 1, type: 'movie', title: 'A Film', year: 2026, status: 'completed', downloadDir: f.stagingDir, filePath: vid };
        const svc = createStagingService({ downloadsManager: manager, settings: { get: () => ({ stagingDir: f.stagingDir, moviesDir: f.moviesDir, tvDir: f.tvDir, organizeMode: 'move' }) } });
        await svc.organize();
        const target = path.join(f.moviesDir, 'A Film (2026)', 'A Film (2026).mp4');
        const listed = await manager.listDownloads();
        assert.deepEqual(listed.missing, []);
        assert.deepEqual(listed.completed.map((d) => d.filePath), [target]);
    });
}

test('a pack file lying directly in staging organizes that file only', async (t) => {
    const f = moveFixture(t, { type: 'series', title: 'A Show', isPack: true, year: null });
    const mine = path.join(f.stagingDir, 'A.Show.S01E01.mkv');
    const other = path.join(f.stagingDir, 'Other.Download.mkv');
    fs.writeFileSync(mine, 'x');
    fs.writeFileSync(other, 'x');
    const svc = f.svc(mine);
    assert.deepEqual(svc.planStaged().items[0].moves.map((m) => m.from), [mine]);
    await svc.organize();
    assert.ok(fs.existsSync(other));
    assert.equal(fs.existsSync(mine), false);
});

test('videos and subtitles that would share a name are all kept: the largest video gets it', async (t) => {
    const f = moveFixture(t, { title: 'A Film' });
    // the small one is walked first
    const small = f.put('Trailer.mkv', 3);
    const film = f.put('Disc/A.Film.mkv', 30);
    const making = f.put('Featurettes/Making.mkv', 5);
    f.put('Subs/One/English.srt');
    f.put('Subs/Two/English.srt');
    const res = await f.svc(small).organize();
    assert.equal(res.movedTotal, 5);
    assert.ok(!res.results[0].placed.some((p) => p.skipped));
    const home = path.join(f.moviesDir, 'A Film (2026)');
    assert.equal(fs.statSync(path.join(home, 'A Film (2026).mkv')).size, 30);
    assert.equal(fs.statSync(path.join(home, 'Extras', 'Trailer.mkv')).size, 3);
    assert.equal(fs.statSync(path.join(home, 'Extras', 'Featurettes', 'Making.mkv')).size, 5);
    assert.equal(fs.readdirSync(path.join(home, 'Subs'), { recursive: true }).filter((n) => n.endsWith('.srt')).length, 2);
    assert.equal(fs.existsSync(film) || fs.existsSync(making), false);
});

test('a file that could not be placed leaves the download listed as not organized', async (t) => {
    const f = moveFixture(t, { title: 'A Film' });
    const vid = f.put('A.Film.mkv', 30);
    f.put('A.Film.en.srt');
    const taken = path.join(f.moviesDir, 'A Film (2026)', 'A Film (2026).mkv');
    fs.mkdirSync(path.dirname(taken), { recursive: true });
    fs.writeFileSync(taken, 'old');
    const svc = f.svc(vid);
    await svc.organize();
    assert.ok(fs.existsSync(vid));
    assert.equal(svc.planStaged().items.length, 1);
});

test('a small episode with "Sample" in its title is organized, a release sample is not', (t) => {
    const f = moveFixture(t, { type: 'series', title: 'A Show', isPack: true, year: null });
    const first = f.put('A.Show.S01E01.mkv', 10);
    f.put('A.Show.S01E01.sample.mkv', 3);
    const titled = f.put('A.Show.S01E02.The.Sample.mkv', 10);
    const item = f.svc(first).planStaged().items[0];
    assert.ok(item.moves.some((m) => m.from === titled));
    assert.deepEqual(item.junk.map((j) => path.basename(j.from)), ['A.Show.S01E01.sample.mkv']);
});

test('a small film with "sample" in its name is kept when it is the only or the largest video', async (t) => {
    const f = moveFixture(t, { title: 'Free Sample' });
    const film = f.put('Free.Sample.2026.mkv', 30);
    f.put('Trailer.mkv', 3);
    const res = await f.svc(film).organize();
    assert.deepEqual(res.results[0].junkRemoved, []);
    assert.equal(fs.statSync(path.join(f.moviesDir, 'Free Sample (2026)', 'Free Sample (2026).mkv')).size, 30);
});

test('files left behind after a partial move stay listed, and a retry finishes them', async (t) => {
    const f = moveFixture(t, { title: 'A Film' });
    const vid = f.put('A.Film.mkv', 300 * 1024 * 1024);
    const sub = f.put('A.Film.en.srt');
    const extra = f.put('sample.mkv', 3);
    const { renameSync } = fs;
    const stuck = t.mock.method(fs, 'renameSync', (from, to) => {
        if (from === sub) throw new Error('EACCES');
        return renameSync(from, to);
    });
    const manager = new DownloadsManager(path.join(f.stagingDir, '..', 'data'));
    manager.downloads.d = { id: 'd', type: 'movie', title: 'A Film', year: 2026, status: 'completed', downloadDir: f.stagingDir, filePath: vid };
    const svc = createStagingService({ downloadsManager: manager, settings: { get: () => ({ stagingDir: f.stagingDir, moviesDir: f.moviesDir, tvDir: f.tvDir, organizeMode: 'move' }) } });
    await svc.organize();
    assert.equal(fs.existsSync(vid), false);
    assert.deepEqual(svc.planStaged().items.map((i) => i.moves.map((m) => m.from)), [[sub]]);
    await svc.organize();
    assert.ok(fs.existsSync(sub) && fs.existsSync(extra)); // junk waits until everything is placed
    stuck.mock.restore();
    await svc.organize();
    assert.equal(fs.existsSync(sub) || fs.existsSync(extra), false);
    assert.ok(manager.downloads.d.organizedAt);
    assert.deepEqual(svc.planStaged().items, []);
    assert.deepEqual(fs.readdirSync(path.join(f.moviesDir, 'A Film (2026)')).sort(), ['A Film (2026).mkv', 'Subs']);
});

test('a hardlink run that partly failed can be finished', async (t) => {
    const f = moveFixture(t, { title: 'A Film' });
    const vid = f.put('A.Film.mkv', 30);
    const sub = f.put('A.Film.en.srt');
    const { linkSync } = fs;
    const otherDrive = () => { throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' }); };
    let broken = true;
    // the video is copied (another drive), the subtitle fails the first time
    t.mock.method(fs, 'linkSync', (from, to) => {
        if (from === vid) return otherDrive();
        if (broken) throw new Error('EACCES');
        return linkSync(from, to);
    });
    const svc = f.svc(vid);
    await svc.organize({ modeOverride: 'hardlink' });
    assert.equal(svc.planStaged().items.length, 1);
    broken = false;
    const res = await svc.organize({ modeOverride: 'hardlink' });
    assert.equal(res.movedTotal, 1);
    assert.deepEqual(svc.planStaged().items, []);
    assert.ok(fs.existsSync(vid) && fs.existsSync(sub));
});

test('a download being converted waits, and a half-written conversion is never moved', async (t) => {
    const f = moveFixture(t, { title: 'A Film' });
    const vid = f.put('A.Film.mkv', 30);
    const half = f.put('A.Film.mp4.tmp.mp4', 40);
    const jobs = new Set([vid]);
    const manager = { downloads: { d: { id: 'd', type: 'movie', title: 'A Film', year: 2026, status: 'completed', downloadDir: f.stagingDir, filePath: vid } }, remuxingJobs: jobs };
    const svc = createStagingService({ downloadsManager: manager, settings: { get: () => ({ stagingDir: f.stagingDir, moviesDir: f.moviesDir, tvDir: f.tvDir, organizeMode: 'move' }) } });
    assert.deepEqual(svc.planStaged().items, []);
    jobs.clear(); // e.g. the conversion was cut off by a restart
    await svc.organize();
    assert.ok(fs.existsSync(half));
    assert.equal(fs.statSync(path.join(f.moviesDir, 'A Film (2026)', 'A Film (2026).mkv')).size, 30);
});
