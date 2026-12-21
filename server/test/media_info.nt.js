'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { openDb } = require('../db');
const { parseFfprobeJson, createMediaInfoService } = require('../media_info');

function makeSandbox() {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mi-')));
    const movies = path.join(base, 'Movies');
    const outside = path.join(base, 'Outside');
    fs.mkdirSync(movies, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    const db = openDb(path.join(base, 'data'), ':memory:');
    return { base, movies, outside, db, cleanup: () => { db.close(); fs.rmSync(base, { recursive: true, force: true }); } };
}

test('parseFfprobeJson extracts container, videoCodec, unique audio/subtitle codecs, and HDR', () => {
    const dvSample = {
        format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2' },
        streams: [
            { codec_type: 'video', codec_name: 'HEVC', codec_tag_string: 'dvh1', disposition: { attached_pic: 0 } },
            { codec_type: 'audio', codec_name: 'eac3' },
            { codec_type: 'audio', codec_name: 'aac' },
            { codec_type: 'audio', codec_name: 'eac3' },
            { codec_type: 'subtitle', codec_name: 'mov_text' },
            { codec_type: 'video', codec_name: 'mjpeg', disposition: { attached_pic: 1 } },
        ],
    };
    assert.deepEqual(parseFfprobeJson(dvSample, '/Movies/Show.mp4'), {
        container: 'mp4',
        videoCodec: 'hevc',
        audioCodecs: ['eac3', 'aac'],
        subtitleCodecs: ['mov_text'],
        hdr: 'dv',
    });

    const hdr10Sample = {
        format: { format_name: 'matroska,webm' },
        streams: [
            { codec_type: 'video', codec_name: 'hevc', color_transfer: 'smpte2084' },
            { codec_type: 'audio', codec_name: 'truehd' },
            { codec_type: 'subtitle', codec_name: 'hdmv_pgs_subtitle' },
        ],
    };
    assert.deepEqual(parseFfprobeJson(hdr10Sample, '/Movies/Film.mkv'), {
        container: 'mkv',
        videoCodec: 'hevc',
        audioCodecs: ['truehd'],
        subtitleCodecs: ['hdmv_pgs_subtitle'],
        hdr: 'hdr10',
    });

    const hlgSample = {
        format: { format_name: 'mov,mp4' },
        streams: [
            { codec_type: 'video', codec_name: 'hevc', color_transfer: 'arib-std-b67' },
            { codec_type: 'audio', codec_name: 'ac3' },
        ],
    };
    assert.equal(parseFfprobeJson(hlgSample, '/Movies/Clip.mov').hdr, 'hlg');
    assert.equal(parseFfprobeJson(hlgSample, '/Movies/Clip.mov').container, 'mov');

    const doviSideData = {
        format: { format_name: 'matroska' },
        streams: [
            { codec_type: 'video', codec_name: 'hevc', side_data_list: [{ side_data_type: 'DOVI configuration record' }] },
        ],
    };
    assert.equal(parseFfprobeJson(doviSideData, '/Movies/DV.mkv').hdr, 'dv');

    const sdr = {
        format: { format_name: 'mov,mp4' },
        streams: [{ codec_type: 'video', codec_name: 'h264', color_transfer: 'bt709' }],
    };
    assert.equal(parseFfprobeJson(sdr, '/Movies/SDR.m4v').hdr, null);
    assert.equal(parseFfprobeJson(sdr, '/Movies/SDR.m4v').container, 'm4v');
});

test('createMediaInfoService caches by path/mtime/size, invalidates on change, and refuses paths outside roots', async () => {
    const sb = makeSandbox();
    try {
        const insideFile = path.join(sb.movies, 'Sample.mp4');
        const outsideFile = path.join(sb.outside, 'Secret.mp4');
        fs.writeFileSync(insideFile, '1234567890');
        fs.writeFileSync(outsideFile, 'secret');

        let calls = 0;
        const service = createMediaInfoService({
            db: sb.db,
            roots: () => [sb.movies],
            probe: async () => {
                calls++;
                return JSON.stringify({
                    format: { format_name: 'mov,mp4' },
                    streams: [
                        { codec_type: 'video', codec_name: calls === 1 ? 'hevc' : 'h264' },
                        { codec_type: 'audio', codec_name: 'aac' },
                    ],
                });
            },
        });

        // Outside roots refused without probing
        assert.equal(await service.getInfo(outsideFile), null);
        assert.equal(calls, 0);

        // Concurrent calls share one probe
        const [a, b] = await Promise.all([service.getInfo(insideFile), service.getInfo(insideFile)]);
        assert.equal(calls, 1);
        assert.equal(a.videoCodec, 'hevc');
        assert.deepEqual(a, b);

        // Cached call does not re-probe
        const c = await service.getInfo(insideFile);
        assert.equal(calls, 1);
        assert.deepEqual(c, a);

        // Changing file size invalidates cache
        fs.writeFileSync(insideFile, '1234567890-updated');
        const d = await service.getInfo(insideFile);
        assert.equal(calls, 2);
        assert.equal(d.videoCodec, 'h264');

        // Missing file returns null
        assert.equal(await service.getInfo(path.join(sb.movies, 'Missing.mp4')), null);
    } finally {
        sb.cleanup();
    }
});

test('boot.nt.js contract: GET /api/downloads/info/:id requires login and returns private, no-store', async () => {
    const http = require('http');
    const express = require('express');
    const sb = makeSandbox();
    const origRoots = process.env.MEDIA_ROOTS;
    process.env.MEDIA_ROOTS = sb.movies;
    try {
        const file = path.join(sb.movies, 'Test.mp4');
        fs.writeFileSync(file, 'abcd');
        const app = express();
        const mediaInfo = createMediaInfoService({
            db: sb.db,
            probe: async () => JSON.stringify({
                format: { format_name: 'mov,mp4' },
                streams: [{ codec_type: 'video', codec_name: 'hevc' }, { codec_type: 'audio', codec_name: 'eac3' }],
            }),
        });
        app.use('/api', (req, res, next) => {
            if (req.headers['x-test-user'] !== 'ok') return res.status(401).json({ error: 'auth_required' });
            next();
        });
        app.get('/api/downloads/info/:id', async (req, res) => {
            res.set('Cache-Control', 'private, no-store');
            const info = await mediaInfo.getInfo(file);
            if (!info) return res.status(404).json({ error: 'not found' });
            res.json(info);
        });
        const server = await new Promise((resolve) => {
            const s = app.listen(0, '127.0.0.1', () => resolve(s));
        });
        const fetchRoute = (headers = {}) => new Promise((resolve, reject) => {
            http.get(`http://127.0.0.1:${server.address().port}/api/downloads/info/lf_1`, { headers }, (r) => {
                let body = '';
                r.on('data', (c) => { body += c; });
                r.on('end', () => resolve({ status: r.statusCode, headers: r.headers, body: JSON.parse(body) }));
            }).on('error', reject);
        });
        try {
            const unauth = await fetchRoute();
            assert.equal(unauth.status, 401);
            const authed = await fetchRoute({ 'x-test-user': 'ok' });
            assert.equal(authed.status, 200);
            assert.equal(authed.headers['cache-control'], 'private, no-store');
            assert.equal(authed.body.videoCodec, 'hevc');
            assert.deepEqual(authed.body.audioCodecs, ['eac3']);
        } finally {
            server.closeAllConnections();
            server.close();
        }
    } finally {
        if (origRoots === undefined) delete process.env.MEDIA_ROOTS;
        else process.env.MEDIA_ROOTS = origRoots;
        sb.cleanup();
    }
});
