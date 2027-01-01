'use strict';
// Plugin "homebot": the HomeBot app's remote. See AGENTS.md.

const { createActions, ActionError } = require('./actions');

const PATH = '/api/homebot';

function register(ctx, { now = () => Date.now() } = {}) {
    if (String(ctx.config.get('MCP_LOCAL_TOKEN', '')).trim().length < 32) return ctx.disable('MCP_LOCAL_TOKEN is not set');
    const actions = createActions({
        now, raw: ctx.db.raw, tmdb: ctx.services.tmdb, upnext: ctx.services.upnext, library: ctx.services.library,
        sdk: ctx.sdk, plugin: (id) => ctx.plugins.get(id),
    });
    const ownKeyOnly = (req, res, next) => (req.login && req.login.boundTo === PATH ? next() : res.status(403).json({ error: 'home_network_key_required' }));

    ctx.app.post(PATH, ctx.auth.requireLogin, ownKeyOnly, ctx.sdk.asyncRoute(async (req, res) => {
        res.set('Cache-Control', 'private, no-store');
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const run = Object.prototype.hasOwnProperty.call(actions, body.do) ? actions[body.do] : null;
        if (!run) return res.status(400).json({ error: 'unknown_action' });
        try {
            const mcp = ctx.plugins.get('mcp');
            const link = mcp && typeof mcp.linkOf === 'function' ? mcp.linkOf(req.login.email) : null;
            if (!link) throw new ActionError(403, 'not_linked', 'Open Cinema and link your profile under Settings, AI assistants.');
            res.json(await run(body, { email: req.login.email, link }));
        } catch (e) {
            if (e instanceof ActionError) return res.status(e.status).json({ error: e.code, message: e.message });
            ctx.log.error(`${body.do} failed:`, e.message);
            res.status(502).json({ error: 'failed', message: 'Cinema could not do that. Try again in a moment.' });
        }
    }));
    return {};
}

module.exports = { register, PATH };
