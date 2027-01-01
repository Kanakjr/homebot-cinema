'use strict';
// Cloudflare Access authentication.
//
// Identity is ONLY accepted from a Cloudflare Access JWT whose signature, issuer
// (and audience, when configured) have been verified against the team's JWKS.
// There is deliberately no `?email=` or hard-coded fallback: port 8080 is
// reachable on the LAN, so any unverified identity source is spoofable.
//
// Env:
//   CF_TEAM_DOMAIN   e.g. "myteam.cloudflareaccess.com"           (required)
//   CF_ACCESS_AUD    AUD tag(s) of the Access app(s), comma separated (strongly recommended)
//   ADMIN_EMAILS     comma separated list of admin login emails   (required for admin)
//   CF_ACCESS_AUD_PATHS  "<aud>=/api/mcp": an Access app whose tokens open that one path and nothing else (comma separated)
//   MCP_LOCAL_TOKEN  an assistant on this home network signs in to /api/mcp and /api/homebot with "Authorization: Bearer <it>" (32+ chars;
//                    unset: off). It acts as the first ADMIN_EMAILS login and opens no other path; each request is bound to the one it asked for.
//   NODE_ENV=development + DEV_EMAIL=you@example.com  -> local dev bypass only

const crypto = require('crypto');
const { createRemoteJWKSet, jwtVerify } = require('jose');

const norm = (s) => String(s || '').trim().toLowerCase();

// "aud=/path,aud2=/path" -> [{ aud, path }]. An entry that does not read like that is dropped: its AUD then opens nothing.
function parsePathAuds(value) {
    return String(value || '').split(',').map((entry) => {
        const [aud, path, ...rest] = entry.split('=').map((x) => x.trim());
        return !rest.length && aud && /^\/api\/[A-Za-z0-9/_-]*[A-Za-z0-9_-]$/.test(path || '') ? { aud, path } : null;
    }).filter(Boolean);
}

// the request path as sent: Express would also match /API/MCP/ to the /api/mcp route, a path-bound token must not
const rawPath = (req) => String(req.originalUrl || req.url || '').split('?')[0];

function loadConfig(env = process.env) {
    const team = String(env.CF_TEAM_DOMAIN || '')
        .trim()
        .replace(/^https?:\/\//, '')
        .replace(/\/+$/, '');
    return {
        team,
        // one AUD per Access application; several apps may front this server (cinema. + streamio.)
        aud: String(env.CF_ACCESS_AUD || '').split(',').map((x) => x.trim()).filter(Boolean),
        pathAuds: parsePathAuds(env.CF_ACCESS_AUD_PATHS),
        admins: String(env.ADMIN_EMAILS || '')
            .split(',')
            .map(norm)
            .filter(Boolean),
        localToken: String(env.MCP_LOCAL_TOKEN || '').trim(),
        devEmail: env.NODE_ENV === 'development' ? norm(env.DEV_EMAIL) : '',
    };
}

function cookieValue(header, name) {
    if (!header) return '';
    for (const part of String(header).split(';')) {
        const i = part.indexOf('=');
        if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
    }
    return '';
}

function createAuth({ db, env = process.env, jwks } = {}) {
    const cfg = loadConfig(env);
    const isProd = env.NODE_ENV === 'production';
    const allowAnyAud = env.ALLOW_ANY_CF_AUD === '1';
    const audMissingInProd = isProd && !!cfg.team && !cfg.aud.length && !allowAnyAud;
    const keySet = audMissingInProd ? null : (jwks || (cfg.team ? createRemoteJWKSet(new URL(`https://${cfg.team}/cdn-cgi/access/certs`)) : null));
    const isAdminEmail = (email) => cfg.admins.includes(norm(email));

    if (!cfg.team && !cfg.devEmail) {
        console.error('[Auth] CF_TEAM_DOMAIN is not set: every /api request will be rejected (503). Set CF_TEAM_DOMAIN, CF_ACCESS_AUD and ADMIN_EMAILS.');
    } else if (audMissingInProd) {
        console.error('[Auth] CF_ACCESS_AUD is not set in production: every /api request will be rejected (503). Set CF_ACCESS_AUD (or ALLOW_ANY_CF_AUD=1 to opt out).');
    } else if (cfg.team && !cfg.aud.length) {
        console.warn('[Auth] CF_ACCESS_AUD is not set: JWT audience is not being checked.');
    }
    if (cfg.team && !cfg.admins.length) {
        console.warn('[Auth] ADMIN_EMAILS is empty: nobody will have admin access.');
    }

    // The local assistant key: these exact paths, and never for a request that came in through Cloudflare.
    const LOCAL_PATHS = ['/api/mcp', '/api/homebot'];
    const digest = (s) => crypto.createHash('sha256').update(s).digest();
    function localAssistant(req) {
        if (cfg.localToken.length < 32 || !cfg.admins.length || !LOCAL_PATHS.includes(rawPath(req))) return null;
        if (req.headers['cf-ray'] || req.headers['cf-connecting-ip'] || req.headers['cf-access-jwt-assertion']) return null;
        const sent = /^Bearer (\S+)$/.exec(String(req.headers.authorization || ''));
        return sent && crypto.timingSafeEqual(digest(sent[1]), digest(cfg.localToken)) ? { email: cfg.admins[0], boundTo: rawPath(req) } : null;
    }

    // Resolves to { email, boundTo } or null. Never throws. boundTo: the one path this login is limited to, else null.
    async function verifiedAccess(req) {
        const local = localAssistant(req);
        if (local) return local;
        if (cfg.devEmail) return { email: cfg.devEmail, boundTo: cfg.pathAuds.some((p) => p.path === rawPath(req)) ? rawPath(req) : null };
        if (!keySet) return null;
        const token = req.headers['cf-access-jwt-assertion'] || cookieValue(req.headers.cookie, 'CF_Authorization');
        if (!token) return null;
        try {
            const opts = { issuer: `https://${cfg.team}` };
            if (cfg.aud.length) opts.audience = [...cfg.aud, ...cfg.pathAuds.map((p) => p.aud)];
            const { payload } = await jwtVerify(token, keySet, opts);
            if (!payload || !payload.email) return null;
            const auds = [].concat(payload.aud || []);
            // checked first: an AUD listed in both settings stays limited to its path
            const bound = cfg.pathAuds.filter((p) => auds.includes(p.aud));
            if (!bound.length) return { email: norm(payload.email), boundTo: null };
            return bound.some((p) => p.path === rawPath(req)) ? { email: norm(payload.email), boundTo: rawPath(req) } : null;
        } catch (e) {
            return null;
        }
    }

    // Resolves to a verified lowercase email, or null. Never throws.
    async function verifiedEmail(req) {
        const access = await verifiedAccess(req);
        return access ? access.email : null;
    }

    async function requireLogin(req, res, next) {
        if (!keySet && !cfg.devEmail) {
            return res.status(503).json({ error: 'auth_not_configured' });
        }
        const access = await verifiedAccess(req);
        if (!access) return res.status(401).json({ error: 'unauthorized' });
        const { email, boundTo } = access;
        let disabled = false;
        try {
            const row = db ? db.touchLogin(email) : null;
            disabled = !!(row && row.disabled);
        } catch (e) {
            // a failed write (disk full, locked) must not sign everyone out, nor let a disabled login in
            console.error('[Auth] touchLogin failed:', e.message);
            try {
                disabled = db.loginDisabled(email);
            } catch (readError) {
                console.error('[Auth] login check failed:', readError.message);
                return res.status(503).json({ error: 'login_check_failed' });
            }
        }
        if (disabled) return res.status(403).json({ error: 'login_disabled' });
        // Admin needs an admin email AND (when an admin-profile gate is set) the unlocked owner profile.
        let isAdmin = isAdminEmail(email);
        if (isAdmin && profileGate) {
            try { isAdmin = !!profileGate(req, email); } catch (e) { isAdmin = false; }
        }
        req.login = { email, isAdmin, ...(boundTo ? { boundTo } : {}) };
        next();
    }

    // gate(req, email) -> bool, installed by the profile routes (OWNER_PROFILE_NAME). Unset: admin by email only.
    let profileGate = null;
    const setAdminProfileGate = (gate) => { profileGate = gate; };

    function requireAdmin(req, res, next) {
        if (!req.login || !req.login.isAdmin) return res.status(403).json({ error: 'admin_only' });
        next();
    }

    return { requireLogin, requireAdmin, verifiedEmail, isAdminEmail, setAdminProfileGate, config: cfg };
}

module.exports = { createAuth, loadConfig, cookieValue, parsePathAuds };
