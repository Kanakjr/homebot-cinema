'use strict';
// Plugin "mcp": the server as tools for AI assistants (MCP over Streamable HTTP at POST /api/mcp).
// Sign-in is Cloudflare Access's (Managed OAuth); core only accepts that app's tokens on this one path.

const { profilePlays } = require('../../../server/sdk');
const { createProtocol } = require('./protocol');
const { createTools, DEFINITIONS, INSTRUCTIONS } = require('./tools');
const { MIGRATIONS, createLinks } = require('./links');

const PATH = '/api/mcp';
const CALLS_PER_10_MIN = 120;

function register(ctx, { now = () => Date.now() } = {}) {
    const tmdb = ctx.services.tmdb;
    if (!tmdb || !tmdb.configured()) return ctx.disable('TMDB_API_KEY is not set');
    // what core's sign-in really accepts: it reads the environment only, not data/plugins.json
    if (!(ctx.auth.boundPaths || []).includes(PATH)) return ctx.disable(`the CF_ACCESS_AUD_PATHS environment variable has no entry for ${PATH}`);
    ctx.db.migrate(MIGRATIONS);
    const links = createLinks({ raw: ctx.db.raw, now });
    const sentinel = ctx.services.sentinel;
    const tools = createTools({
        tmdb, links, now, raw: ctx.db.raw, db: ctx.db, adminFor: ctx.auth.adminFor, region: ctx.services.region,
        library: ctx.services.library, downloads: ctx.services.downloads, sentinel, quality: ctx.services.quality, probeMany: ctx.services.probeMany,
        fetchStreams: (type, videoId) => sentinel.fetchStreams(type, videoId),
        upnext: ctx.services.upnext,
        // optional, and looked up when called: it may load after this plugin
        plays: (profileId) => profilePlays(ctx.plugins.get('nowplaying'), profileId),
        fetchMeta: async (type, imdbId) => ((await sentinel.fetchJson(`https://v3-cinemeta.strem.io/meta/${type}/${imdbId}.json`)) || {}).meta,
    });

    const calls = new Map(); // email -> times in the last 10 minutes
    const tooMany = (email) => {
        const recent = (calls.get(email) || []).filter((t) => t > now() - 600000);
        recent.push(now());
        calls.set(email, recent);
        return recent.length > CALLS_PER_10_MIN;
    };

    const handle = createProtocol({
        serverInfo: { name: 'homebot-cinema', title: 'HomeBot Cinema', version: String(ctx.manifest.version || '0.1.0') },
        instructions: INSTRUCTIONS,
        tools: DEFINITIONS,
        allowedOrigins: ctx.config.list('MCP_ALLOWED_ORIGINS', ','),
        call: async (name, args, req) => {
            const started = now();
            if (tooMany(req.login.email)) return { result: { error: 'slow_down', message: 'Too many calls. Wait a few minutes.' }, isError: true };
            const { result, isError, cause } = await tools.run(name, args, req.login.email);
            // no arguments, tokens or emails in the log
            ctx.log.info(`${name}: ${isError ? result.error : 'ok'} in ${now() - started} ms`);
            if (cause) ctx.log.error(`${name} failed:`, cause.message);
            return { result, isError };
        },
    });

    // only a token made for this path: a browser session or any other login cannot call the tools
    const assistantOnly = (req, res, next) => (req.login && req.login.boundTo === PATH ? next() : res.status(403).json({ error: 'assistant_sign_in_required' }));
    ctx.app.all(PATH, ctx.auth.requireLogin, assistantOnly, (req, res) => {
        handle(req, res).catch((e) => {
            ctx.log.error('request failed:', e.message);
            if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal error' } });
        });
    });

    // ---- Settings > AI assistants (the app's own pages; an assistant's token cannot reach these) ----
    const appOnly = (req, res, next) => (req.login && req.login.boundTo ? res.status(403).json({ error: 'not_from_an_assistant' }) : next());
    const state = (req) => {
        const link = links.get(req.login.email);
        return {
            url: ctx.config.get('MCP_URL', ''),
            link: link ? { here: link.profile.id === req.profile.id, profileName: link.profile.name, canAdd: link.canAdd, canDownload: link.canDownload, canFollow: link.canFollow, canHistory: link.canHistory, lastUsedAt: link.lastUsedAt || null } : null,
            isKid: !!req.profile.is_kid,
            mayFollow: !req.profile.is_kid && ctx.auth.adminFor(req.login.email, req.profile.id),
        };
    };

    ctx.app.get(`${PATH}/link`, ctx.auth.requireLogin, appOnly, ctx.auth.requireProfile, (req, res) => res.json(state(req)));

    // requireProfile: a profile with a PIN has to be unlocked at this moment
    ctx.app.put(`${PATH}/link`, ctx.auth.requireLogin, appOnly, ctx.auth.requireProfile, (req, res) => {
        const { canAdd = true, canDownload = false, canFollow = false, canHistory = false } = req.body || {};
        if ((canDownload || canFollow) && req.profile.is_kid) return res.status(403).json({ error: 'kids_restricted' });
        if (canFollow && !ctx.auth.adminFor(req.login.email, req.profile.id)) return res.status(403).json({ error: 'admin_only' });
        links.set(req.login.email, req.profile.id, { canAdd, canDownload, canFollow, canHistory });
        ctx.db.audit(req.login.email, req.profile.id, 'mcp.link', { canAdd: !!canAdd, canDownload: !!canDownload, canFollow: !!canFollow, canHistory: !!canHistory });
        res.json(state(req));
    });

    ctx.app.delete(`${PATH}/link`, ctx.auth.requireLogin, appOnly, (req, res) => {
        const removed = links.remove(req.login.email);
        if (removed) ctx.db.audit(req.login.email, null, 'mcp.unlink', null);
        res.json({ removed });
    });

    // the linked profile, for plugin "homebot" (same person, same switches)
    return { linkOf: (email) => links.get(email) };
}

module.exports = { register, PATH };
