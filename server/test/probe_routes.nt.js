'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { registerProbeRoutes } = require('../grabber/probe_routes');

test('POST /api/streams/probe: an object for infoHash is ignored instead of rejecting the async handler', async () => {
    const app = express();
    app.use(express.json());
    registerProbeRoutes(app, { probeMany: async () => ({}) });
    const srv = app.listen(0, '127.0.0.1');
    await require('node:events').once(srv, 'listening');
    try {
        const r = await fetch(`http://127.0.0.1:${srv.address().port}/api/streams/probe`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ streams: [{ infoHash: { toString: 1 } }] }), signal: AbortSignal.timeout(5000),
        });
        assert.equal(r.status, 400);
    } finally {
        srv.close();
    }
});
