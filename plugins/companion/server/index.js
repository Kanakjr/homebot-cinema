'use strict';
// Plugin "companion": bridge to the HomeBot Companion. See AGENTS.md.
const net = require('net');
const { createBridge } = require('./bridge');

function register(ctx, deps = {}) {
    const token = ctx.config.get('COMPANION_TOKEN', '');
    if (!token) return ctx.disable('COMPANION_TOKEN not set');
    const remote = ctx.plugins.get('remote');
    if (!remote || !remote.registry) return ctx.disable('plugin "remote" is not active');
    const host = ctx.config.get('COMPANION_HOST', 'host.docker.internal');
    const port = Number(ctx.config.get('COMPANION_PORT', '8345')) || 8345;
    // Skip intro / recap: the "skip" plugin's segments, if it exports a lookup (segments(videoId)).
    const skip = ctx.plugins.get('skip');
    const segmentsFor = skip && typeof skip.segments === 'function' ? (id) => skip.segments(id) : null;
    const bridge = createBridge({
        registry: remote.registry,
        segmentsFor,
        token,
        log: ctx.log,
        connect: deps.connect || (() => net.createConnection({ host, port })),
    });
    bridge.start();
    homeRoutes(ctx, bridge);
    ctx.log.info(`bridging cast screens to the companion at ${host}:${port}`);
    return { bridge };
}

// The player's Home panel. Admin only: these are the lights of a real room, not a per-profile setting.
function homeRoutes(ctx, bridge) {
    const { app, auth } = ctx;
    const gone = { available: false, auto: false, hold: null, scenes: [] };
    app.get('/api/companion/home', auth.requireAdmin, (req, res) => {
        res.set('Cache-Control', 'private, no-store');
        res.json(bridge.home || gone);
    });
    app.post('/api/companion/home', auth.requireAdmin, async (req, res) => {
        const { auto, scene, level } = req.body || {};
        const known = bridge.home && bridge.home.scenes.some((s) => s.id === scene);
        const dim = Number.isInteger(level) && level >= 1 && level <= 100;
        if (typeof auto !== 'boolean' && !known && !dim) return res.status(400).json({ error: 'auto, scene or level expected' });
        const change = typeof auto === 'boolean' ? { auto } : known ? { scene } : { level };
        const state = await bridge.setHome(change);
        if (!state) return res.status(503).json({ error: 'companion_unavailable' });
        res.json(state);
    });
}

module.exports = { register };
