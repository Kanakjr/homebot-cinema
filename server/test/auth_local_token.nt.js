'use strict';
// The local assistant key opens /api/mcp and /api/homebot, and nothing else.
const test = require('node:test');
const assert = require('node:assert');
const { createAuth } = require('../auth');

const KEY = 'k'.repeat(48);
const env = { CF_TEAM_DOMAIN: 'x.cloudflareaccess.com', CF_ACCESS_AUD: 'a', ADMIN_EMAILS: 'owner@example.com', MCP_LOCAL_TOKEN: KEY };

async function call(auth, path, headers) {
    const req = { originalUrl: path, headers };
    let status = 200;
    const res = { status(s) { status = s; return this; }, json() {} };
    await auth.requireLogin(req, res, () => {});
    return { status, login: req.login };
}

test('the key signs in on /api/mcp as the owner, bound to that path', async () => {
    const r = await call(createAuth({ env }), '/api/mcp', { authorization: `Bearer ${KEY}` });
    assert.deepStrictEqual([r.status, r.login.email, r.login.boundTo], [200, 'owner@example.com', '/api/mcp']);
});

test('the key signs in on /api/homebot, bound to that path only', async () => {
    const auth = createAuth({ env });
    const good = { authorization: `Bearer ${KEY}` };
    const r = await call(auth, '/api/homebot', good);
    assert.deepStrictEqual([r.status, r.login.boundTo], [200, '/api/homebot']);
    for (const [path, headers] of [['/api/homebot', {}], ['/api/homebot/x', good], ['/api/homebots', good], ['/API/homebot', good], ['/api/homebot', { ...good, 'cf-ray': '1' }]]) {
        assert.strictEqual((await call(auth, path, headers)).status, 401, path);
    }
});

test('wrong, missing, short, other path or through Cloudflare: refused', async () => {
    const auth = createAuth({ env });
    const good = { authorization: `Bearer ${KEY}` };
    for (const [path, headers] of [['/api/mcp', {}], ['/api/mcp', { authorization: 'Bearer nope' }], ['/api/library', good],
        ['/API/MCP', good], ['/api/mcp', { ...good, 'cf-ray': '1' }], ['/api/mcp', { ...good, 'cf-connecting-ip': '1.2.3.4' }]]) {
        assert.strictEqual((await call(auth, path, headers)).status, 401, `${path} ${Object.keys(headers)}`);
    }
    assert.strictEqual((await call(createAuth({ env: { ...env, MCP_LOCAL_TOKEN: 'short' } }), '/api/mcp', { authorization: 'Bearer short' })).status, 401);
});
