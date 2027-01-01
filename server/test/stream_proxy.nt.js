const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const { once } = require('node:events');
const { createUpstreamAgent, forward, IDLE_SOCKET_MS } = require('../stream_proxy');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const listen = async (t, server) => {
    const sockets = new Set();
    server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { sockets.forEach((s) => s.destroy()); server.close(); });
    return server.address().port;
};

// a proxy in front of `upstreamPort`; `before` stands for the torrent warm-up
const proxy = async (t, upstreamPort, { before } = {}) => {
    const agent = createUpstreamAgent();
    t.after(() => agent.destroy());
    const errors = [];
    const port = await listen(t, http.createServer(async (req, res) => {
        res.status = (code) => { res.statusCode = code; return res; };
        res.json = (body) => res.end(JSON.stringify(body));
        if (before) await before(res);
        forward(req, res, { agent, host: '127.0.0.1', port: upstreamPort, path: req.url, method: req.method }, (proxyRes) => {
            res.writeHead(proxyRes.statusCode, proxyRes.headers);
            proxyRes.pipe(res);
        }, (...a) => errors.push(a.join(' ')));
    }));
    return { port, errors };
};

const get = (port, method = 'GET') => new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, method, agent: false }, (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('error', () => {});
        res.on('close', () => resolve({ status: res.statusCode, body, complete: res.complete }));
    });
    req.on('error', (err) => resolve({ error: err.code || err.message }));
    req.end();
});

// answers the first request of each connection and drops the connection when a second one arrives on it
const closingUpstream = () => {
    const seen = [];
    const server = net.createServer((socket) => {
        let n = 0;
        socket.on('error', () => {});
        socket.on('data', (d) => {
            seen.push(d.toString().split(' ')[0]);
            if (n++) return socket.destroy();
            socket.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok');
        });
    });
    return { server, seen };
};

test('a GET on a connection the streaming server just closed is sent again', async (t) => {
    const up = closingUpstream();
    const p = await proxy(t, await listen(t, up.server));
    assert.equal((await get(p.port)).body, 'ok');
    const second = await get(p.port);
    assert.deepEqual([second.status, second.body], [200, 'ok']);
    assert.equal(up.seen.length, 3);
    assert.deepEqual(p.errors, []);
});

test('a POST is not repeated: it fails and is logged', async (t) => {
    const up = closingUpstream();
    const p = await proxy(t, await listen(t, up.server));
    await get(p.port);
    assert.equal((await get(p.port, 'POST')).status, 502);
    assert.equal(up.seen.length, 2);
    assert.equal(p.errors.length, 1);
});

test('an idle connection is dropped before the streaming server closes it (5 s)', () => {
    assert.ok(IDLE_SOCKET_MS < 5000);
    assert.equal(createUpstreamAgent().options.timeout, IDLE_SOCKET_MS);
});

test('a streaming server that drops a fresh connection is a logged 502, not retried', async (t) => {
    let connections = 0;
    const p = await proxy(t, await listen(t, net.createServer((s) => { connections++; s.on('error', () => {}); s.on('data', () => s.destroy()); })));
    assert.equal((await get(p.port)).status, 502);
    assert.equal(connections, 1);
    assert.equal(p.errors.length, 1);
});

test('the streaming server dying mid-body cuts the viewer off and is logged once', async (t) => {
    const p = await proxy(t, await listen(t, net.createServer((s) => {
        s.on('error', () => {});
        s.on('data', () => { s.write('HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\npart', () => setTimeout(() => s.destroy(), 30)); });
    })));
    const r = await get(p.port);
    assert.equal(r.complete, false);
    assert.equal(p.errors.length, 1);
    assert.match(p.errors[0], /cut off/);
});

test('a viewer leaving aborts the upstream request quietly, before and during the answer', async (t) => {
    for (const answer of [false, true]) {
        let closed = false;
        const upstream = http.createServer((req, res) => {
            res.on('close', () => { closed = true; });
            if (answer) res.write('part');
        });
        const p = await proxy(t, await listen(t, upstream));
        const req = http.get({ host: '127.0.0.1', port: p.port, agent: false }, (res) => { res.on('error', () => {}); });
        req.on('error', () => {});
        await wait(60);
        req.destroy();
        await wait(60);
        assert.equal(closed, true);
        assert.deepEqual(p.errors, []);
    }
});

test('a viewer who left during the warm-up causes no upstream request', async (t) => {
    let requests = 0;
    let release;
    const left = new Promise((r) => { release = r; });
    const p = await proxy(t, await listen(t, http.createServer((req, res) => { requests++; res.end(); })), {
        before: async (res) => { await once(res, 'close'); release(); },
    });
    const req = http.get({ host: '127.0.0.1', port: p.port, agent: false });
    req.on('error', () => {});
    await wait(40);
    req.destroy();
    await left;
    await wait(40);
    assert.equal(requests, 0);
});

test('the idle limit does not cut off a slow answer, on a new or a reused connection', async (t) => {
    let n = 0;
    const p = await proxy(t, await listen(t, http.createServer((req, res) => {
        setTimeout(() => res.end('late'), n++ ? IDLE_SOCKET_MS + 500 : 0);
    })));
    await get(p.port);
    assert.equal((await get(p.port)).body, 'late');
    assert.deepEqual(p.errors, []);
});
