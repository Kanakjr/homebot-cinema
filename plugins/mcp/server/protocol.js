'use strict';
// JSON-RPC and MCP over Streamable HTTP, stateless, tools only, JSON answers. Knows nothing about Cinema.
// Two generations are spoken: 2026-07-28 (every request says its version in _meta; server/discover) and the
// 2025 revisions that start with "initialize".

const CURRENT = '2026-07-28';
const LEGACY = ['2025-03-26', '2025-06-18', '2025-11-25'];
const META_VERSION = 'io.modelcontextprotocol/protocolVersion';
const MAX_BODY = 64 * 1024;

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

// "=?base64?...?=" is how a header carries a value that is not plain ASCII
const headerValue = (v) => {
    const m = /^=\?base64\?(.*)\?=$/.exec(String(v || ''));
    return m ? Buffer.from(m[1], 'base64').toString('utf8') : v;
};

/** createProtocol({ serverInfo, instructions, tools: [definitions], call(name, args, req) -> { result, isError } }) */
function createProtocol({ serverInfo, instructions, tools, call, allowedOrigins = [] }) {
    const capabilities = { tools: {} };
    const names = new Set(tools.map((t) => t.name));

    const send = (res, status, body) => res.status(status).json(body);
    const error = (res, status, id, code, message, data) => send(res, status, { jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message, ...(data ? { data } : {}) } });

    return async function handle(req, res) {
        res.set('Cache-Control', 'no-store');
        if (req.method !== 'POST') {
            res.set('Allow', 'POST');
            return res.status(405).json({ error: 'method_not_allowed' });
        }
        const origin = req.headers.origin;
        if (origin && !allowedOrigins.includes(origin)) return res.status(403).json({ error: 'origin_not_allowed' });
        if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return res.status(415).json({ error: 'json_only' });
        const msg = req.body;
        if (Number(req.headers['content-length']) > MAX_BODY || Buffer.byteLength(JSON.stringify(msg) || '') > MAX_BODY) return error(res, 413, null, -32600, 'Request too large');
        if (!isObject(msg) || msg.jsonrpc !== '2.0') return error(res, 400, null, -32600, 'One JSON-RPC 2.0 message per request');
        const { id, method } = msg;
        if (typeof method !== 'string') {
            if (id !== undefined && ('result' in msg || 'error' in msg)) return res.status(202).end();
            return error(res, 400, id, -32600, 'Invalid request');
        }
        if (id === undefined) return res.status(202).end(); // a notification
        const params = isObject(msg.params) ? msg.params : {};

        const version = isObject(params._meta) ? params._meta[META_VERSION] : undefined;
        const headerVersion = req.headers['mcp-protocol-version'];
        const modern = version !== undefined || headerVersion === CURRENT;
        if (modern) {
            if (version !== undefined && version !== CURRENT) return error(res, 400, id, -32022, 'Unsupported protocol version', { supported: [CURRENT, ...LEGACY], requested: String(version) });
            const mismatch = headerVersion !== version
                || headerValue(req.headers['mcp-method']) !== method
                || (method === 'tools/call' && headerValue(req.headers['mcp-name']) !== params.name);
            if (mismatch) return error(res, 400, id, -32020, 'Header mismatch: MCP-Protocol-Version, Mcp-Method and Mcp-Name must match the body');
        } else if (headerVersion && !LEGACY.includes(headerVersion)) {
            return error(res, 400, id, -32022, 'Unsupported protocol version', { supported: [CURRENT, ...LEGACY], requested: String(headerVersion) });
        }

        const reply = (result, cacheable = false) => send(res, 200, {
            jsonrpc: '2.0', id,
            result: modern ? { resultType: 'complete', ...result, ...(cacheable ? { ttlMs: 300000, cacheScope: 'private' } : {}) } : result,
        });

        if (!modern && method === 'initialize') {
            const asked = params.protocolVersion;
            return reply({ protocolVersion: LEGACY.includes(asked) ? asked : LEGACY[LEGACY.length - 1], capabilities, serverInfo, instructions });
        }
        if (modern && method === 'server/discover') {
            return reply({ supportedVersions: [CURRENT, ...LEGACY], capabilities, instructions, _meta: { 'io.modelcontextprotocol/serverInfo': serverInfo } }, true);
        }
        if (!modern && method === 'ping') return reply({});
        if (method === 'tools/list') return reply({ tools }, true);
        if (method === 'tools/call') {
            if (!names.has(params.name)) return error(res, 200, id, -32602, `Unknown tool: ${String(params.name).slice(0, 80)}`);
            const { result, isError } = await call(params.name, isObject(params.arguments) ? params.arguments : {}, req);
            return reply({ content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result, isError: !!isError });
        }
        return error(res, modern ? 404 : 200, id, -32601, 'Method not found');
    };
}

module.exports = { createProtocol, CURRENT, LEGACY, MAX_BODY };
