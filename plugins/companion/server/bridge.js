'use strict';
// Bridge between plugin "remote"'s target registry and the HomeBot Companion (TCP, newline JSON).
// Pure enough to test: the registry and the socket factory are passed in.

const MAX_LINE = 8192;
// The player reports every 5 s, paused or not, and says "idle" when it leaves the player. Quitting
// the app says nothing: remote keeps the target "playing" (and "online" for 45 s), so the board
// stayed in movie mode until the report went stale. A playing target that missed two reports
// (12 s) is gone; a paused one gets longer, since some players report less often while paused.
const STALE_MS = 20000;
const STALE_PLAYING_MS = 12000;
const ACTIONS = new Set(['pause', 'resume', 'seek', 'setVolume', 'next', 'key']);
// "key" reaches the player as a synthetic key press. Only these, never an arbitrary key:
// C = toggle subtitles (the player's own shortcut).
const KEYS = { c: { key: 'c', code: 'KeyC', keyCode: 67 } };
const SEG_TYPES = new Set(['intro', 'recap', 'credits']);
const MAX_SEGS = 4;
const HOME_WAIT_MS = 2000;

const isLevel = (v) => Number.isInteger(v) && v >= 1 && v <= 100;

/** companion's "home" message -> what the player's Home panel is given */
function homeState(msg) {
    const scenes = (Array.isArray(msg.scenes) ? msg.scenes : [])
        .filter((s) => s && typeof s.id === 'string' && typeof s.name === 'string')
        .slice(0, 12)
        .map((s) => ({
            id: s.id.slice(0, 20),
            name: s.name.slice(0, 24),
            ...(/^#[0-9a-f]{6}$/i.test(s.color) ? { color: s.color } : {}),
        }));
    return {
        available: msg.available === true && scenes.length > 0,
        auto: msg.auto === true,
        hold: msg.hold === 'level' || scenes.some((s) => s.id === msg.hold) ? msg.hold : null,
        scenes,
        // brightness for the dimmer; a companion without one leaves it out and the panel hides the slider
        ...('level' in msg ? { level: Number.isFinite(msg.level) ? msg.level : null } : {}),
        ...('scene' in msg ? { scene: scenes.some((s) => s.id === msg.scene) ? msg.scene : null } : {}),
    };
}

/** skip plugin segments -> the few the board needs: [{type, start, end}] in seconds */
function boardSegments(list) {
    return (Array.isArray(list) ? list : [])
        .filter((s) => s && SEG_TYPES.has(s.type) && Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start)
        .slice(0, MAX_SEGS)
        .map((s) => ({ type: s.type, start: Math.round(s.start * 10) / 10, end: Math.round(s.end * 10) / 10 }));
}

/** "tt123:2:5" -> "S2 E5" */
function episodeLabel(videoId) {
    const m = /:(\d+):(\d+)$/.exec(videoId || '');
    return m ? `S${Number(m[1])} E${Number(m[2])}` : '';
}

/** The target worth showing: playing first, then paused; the current one wins ties. */
function pickTarget(targets, currentId, now = Date.now()) {
    const fresh = (t) => !Number.isFinite(t.nowPlaying.updatedAt)
        || now - t.nowPlaying.updatedAt < (t.state === 'playing' ? STALE_PLAYING_MS : STALE_MS);
    // connected: false = the receiver's event stream closed (the app quit). Only newer remotes
    // report it; older ones fall back to the staleness above.
    const live = (targets || []).filter((t) => t && t.nowPlaying && t.connected !== false
        && (t.state === 'playing' || t.state === 'paused') && fresh(t));
    if (!live.length) return null;
    const rank = (t) => (t.state === 'playing' ? 2 : 1) + (t.id === currentId ? 0.5 : 0);
    return live.sort((a, b) => rank(b) - rank(a) || String(b.updatedAt).localeCompare(String(a.updatedAt)))[0];
}

/** remote's target -> companion "np" message */
function toNowPlaying(target, segs) {
    if (!target) return { t: 'np', state: 'idle' };
    const np = target.nowPlaying || {};
    const series = np.type === 'series';
    const msg = {
        t: 'np',
        state: target.state === 'paused' || np.paused ? 'paused' : 'playing',
        title: (series && np.showName) || np.title || 'Now playing',
        sub: series ? (episodeLabel(np.videoId) || (np.showName ? np.title : '')) : '',
        kind: series ? 'episode' : 'movie',
        target: target.name || '',
    };
    if (Number.isFinite(np.durationMs)) msg.dur = Math.round(np.durationMs / 100) / 10;
    if (Number.isFinite(np.timeMs)) msg.pos = Math.round(np.timeMs / 100) / 10;
    if (Number.isFinite(np.volume)) msg.vol = np.volume;
    if (segs && segs.length) msg.seg = segs;
    return msg;
}

function createBridge({ registry, connect, token, log = console, minBackoffMs = 2000, maxBackoffMs = 30000,
    now = Date.now, sweepMs = 2000, segmentsFor = null, segmentRetryMs = 60000 }) {
    let sock = null;
    let buf = '';
    let backoff = minBackoffMs;
    let timer = null;
    let stopped = false;
    let currentId = null;
    let lastSent = '';
    let lastTargets = [];
    let sweep = null;
    let home = null; // last "home" message; null until the companion sends one (older ones never do)
    let homeWaiters = [];
    // skip segments per videoId: looked up once, again later when the lookup failed (segmentsFor is the skip plugin's export)
    const segCache = new Map();
    function segsFor(videoId) {
        if (!segmentsFor || !videoId) return null;
        const hit = segCache.get(videoId);
        if (hit && !(hit.retryAt && now() >= hit.retryAt)) return hit.segs;
        const entry = { segs: hit ? hit.segs : null, retryAt: 0 }; // retryAt 0: in flight or answered
        segCache.set(videoId, entry);
        if (segCache.size > 50) segCache.delete(segCache.keys().next().value);
        const later = () => { entry.retryAt = now() + segmentRetryMs; };
        Promise.resolve()
            .then(() => segmentsFor(videoId))
            .then((r) => {
                entry.segs = boardSegments(r && r.segments ? r.segments : r);
                // the skip plugin answers an IntroDB failure with what else it has (chapters), not with a rejection
                if (r && r.introdb === 'error') later();
                publish();
            })
            .catch((e) => {
                later();
                if (log && log.warn) log.warn(`skip segments for ${videoId}: ${e.message}`);
            });
        return entry.segs;
    }

    function send(msg) {
        if (!sock || sock.destroyed || !sock.helloSent) return false;
        sock.write(JSON.stringify(msg) + '\n');
        return true;
    }

    function publish(force = false) {
        const target = pickTarget(lastTargets, currentId, now());
        currentId = target ? target.id : null;
        const msg = toNowPlaying(target, target && target.nowPlaying ? segsFor(target.nowPlaying.videoId) : null);
        const key = JSON.stringify(msg);
        if (!force && key === lastSent) return;
        if (send(msg)) lastSent = key;
    }

    function onCommand(cmd) {
        const action = cmd && cmd.action;
        if (!ACTIONS.has(action) || !currentId) return { ok: false };
        let payload = cmd.payload && typeof cmd.payload === 'object' ? cmd.payload : {};
        if (action === 'key') {
            const k = KEYS[String(payload.key || '').toLowerCase()];
            if (!k) return { ok: false };
            payload = k;
        }
        const res = registry.sendCommand(currentId, action, payload, null);
        if (log && log.info) log.info(`board: ${action} -> ${currentId} (${res && res.ok ? 'sent' : (res && res.error) || 'failed'})`);
        return res;
    }

    function onLine(line) {
        let msg;
        try { msg = JSON.parse(line); } catch (_) { return; }
        if (!msg || typeof msg !== 'object') return;
        if (msg.t === 'ping') send({ t: 'pong' });
        else if (msg.t === 'cmd') onCommand(msg);
        else if (msg.t === 'home') {
            home = homeState(msg);
            homeWaiters.splice(0).forEach((done) => done());
        }
    }

    /** { auto: bool }, { scene: id } or { level: 1..100 }. Resolves with the companion's answer, or null if it cannot be asked. */
    function setHome(change) {
        if (!home || !home.available) return Promise.resolve(null);
        const msg = { t: 'home' };
        if (typeof change.auto === 'boolean') msg.auto = change.auto;
        else if (home.scenes.some((s) => s.id === change.scene)) msg.scene = change.scene;
        else if (isLevel(change.level) && 'level' in home) msg.level = change.level;
        else return Promise.resolve(null);
        return new Promise((resolve) => {
            const timer = setTimeout(() => done(), HOME_WAIT_MS);
            function done() {
                clearTimeout(timer);
                homeWaiters = homeWaiters.filter((w) => w !== done);
                resolve(home);
            }
            homeWaiters.push(done);
            if (!send(msg)) done();
        });
    }

    function scheduleReconnect() {
        if (stopped || timer) return;
        timer = setTimeout(() => { timer = null; dial(); }, backoff);
        backoff = Math.min(backoff * 2, maxBackoffMs);
    }

    function dial() {
        if (stopped) return;
        const s = connect();
        sock = s;
        buf = '';
        s.setEncoding && s.setEncoding('utf8');
        s.on('connect', () => {
            s.write(JSON.stringify({ t: 'hello', role: 'cinema', token }) + '\n');
            s.helloSent = true;
            backoff = minBackoffMs;
            if (log && log.info) log.info('connected to the companion');
            publish(true);
        });
        s.on('data', (chunk) => {
            buf += chunk;
            if (buf.length > MAX_LINE * 4) { buf = ''; return; }
            let i;
            while ((i = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, i);
                buf = buf.slice(i + 1);
                if (line.trim()) onLine(line);
            }
        });
        s.on('error', () => { /* 'close' follows and reconnects */ });
        s.on('close', () => {
            if (sock === s) { sock = null; home = null; }
            scheduleReconnect();
        });
    }

    function start() {
        registry.attachControllerStream({
            sendEvent: (event, data) => {
                if (event !== 'targets' || !data) return;
                lastTargets = Array.isArray(data.targets) ? data.targets : [];
                publish();
            },
        }, null, null);
        // Re-check on a timer too: a target that stopped reporting sends no broadcast.
        sweep = setInterval(() => {
            try { lastTargets = registry.listTargets(null); } catch (_) { /* keep the last list */ }
            publish();
        }, sweepMs);
        if (sweep.unref) sweep.unref();
        dial();
    }

    function stop() {
        stopped = true;
        if (timer) clearTimeout(timer);
        if (sweep) clearInterval(sweep);
        if (sock) sock.destroy();
    }

    return { start, stop, publish, onCommand, setHome, get home() { return home; }, get currentId() { return currentId; } };
}

module.exports = { createBridge, homeState, pickTarget, toNowPlaying, boardSegments, episodeLabel, STALE_MS, STALE_PLAYING_MS };
