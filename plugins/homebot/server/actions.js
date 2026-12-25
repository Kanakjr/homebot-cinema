'use strict';
// What the HomeBot app can ask for. Each action takes (body, { email, link }) and acts for the linked profile.

const ID_RE = /^tt\d{1,10}$/;
const KINDS = ['movie', 'series'];
const MOODS = {
    all: () => true,
    // TMDB has no horror genre for series; For you keeps its own lane of them
    scary: (t) => t.genres.includes('Horror') || t.lane === 'horror',
    funny: (t) => t.genres.includes('Comedy'),
    hindi: (t) => t.language === 'hi',
    anime: (t) => t.language === 'ja' && t.genres.includes('Animation'),
    short: (t) => t.type === 'movie' && t.runtimeMin > 0 && t.runtimeMin <= 120,
};
// more of the same from TMDB when the profile's own rows hold too few
const MORE = { scary: { genres: ['Horror'], only: 'movie' }, funny: { genres: ['Comedy'] }, hindi: { lang: 'hi' }, anime: { genres: ['Animation'], lang: 'ja' } };
const ENOUGH = 18;
const MAX_TITLES = 60;
const MARKS_TTL = 10 * 60 * 1000;
const COMMANDS = { pause: 'pause', resume: 'resume', next: 'next', stop: 'stop' };

class ActionError extends Error {
    constructor(status, code, message) {
        super(message);
        this.status = status;
        this.code = code;
    }
}
const fail = (status, code, message) => { throw new ActionError(status, code, message); };
const text = (v, n) => String(v || '').trim().slice(0, n);

function createActions({ now, raw, tmdb, upnext, library, sdk, plugin }) {
    const registry = () => {
        const remote = plugin('remote');
        return remote && remote.registry ? remote.registry : fail(503, 'no_remote', 'Cinema\'s remote control is switched off.');
    };
    const titleOf = (body) => {
        const id = String(body.id || '');
        if (!ID_RE.test(id) || !KINDS.includes(body.type)) fail(400, 'bad_title', 'That is not a title Cinema knows.');
        return { id, type: body.type };
    };
    const savedIds = (who) => new Set(sdk.savedItems(raw, who.link.profile.id).map((i) => i._id));
    const kidOk = (who) => (t) => !who.link.profile.isKid || sdk.kidSafe(t.type, t.genreIds || []);
    const card = (t) => ({
        id: t.id, type: t.type, title: text(t.name, 160), year: t.year || null, rating: Number(t.rating) || null,
        minutes: t.runtimeMin || null, genres: (t.genres || []).slice(0, 4), reason: (t.reasons || [])[0] || null,
    });
    const profileRow = (who) => ({ id: who.link.profile.id, name: who.link.profile.name, is_kid: who.link.profile.isKid ? 1 : 0 });

    /** Continue watching, and episodes out now or in the next two weeks. */
    async function home(_body, who) {
        if (!who.link.canHistory) fail(403, 'not_allowed', 'In Cinema, turn on "Let it see what you watch" under Settings, AI assistants.');
        const { profile } = who.link;
        const history = sdk.mergePlays(sdk.profileHistory(raw, profile.id, Infinity, { playedOnly: true }), sdk.profilePlays(plugin('nowplaying'), profile.id));
        const [going, episodes] = await Promise.all([upnext.continueWatching(profile.id, { limit: 10, history }), upnext.upcoming(profile.id)]);
        return {
            continue: going.filter((i) => ID_RE.test(i.id) && i.mode !== 'upcoming').map((i) => ({
                id: i.id, type: i.type, title: text(i.name, 160), resume: i.mode === 'resume', season: i.season ?? null, episode: i.episode ?? null,
                progress: i.mode === 'resume' ? i.progress : 0, minutesLeft: i.mode === 'resume' ? Math.round(i.remainingMs / 60000) : null,
            })),
            episodes: episodes.slice(0, 12).map((e) => ({
                id: e.metaId, title: text(e.name, 160), season: e.season, episode: e.episode, name: e.title, airs: e.released, out: Date.parse(e.released) <= now(),
            })),
        };
    }

    async function foryou(body, who) {
        const mood = Object.prototype.hasOwnProperty.call(MOODS, body.mood) ? body.mood : 'all';
        const typeFilter = KINDS.includes(body.type) ? body.type : 'all';
        const own = plugin('foryou');
        const { rows } = own && own.rowsFor ? await own.rowsFor(profileRow(who), { typeFilter }) : { rows: [] };
        const found = new Map();
        // a card from each row in turn, so the first screen is a mix and not all of row one
        for (let i = 0; i < 40; i++) for (const row of rows) if (row.items[i] && !found.has(row.items[i].id)) found.set(row.items[i].id, row.items[i]);
        let list = [...found.values()].filter((t) => ID_RE.test(t.id) && MOODS[mood]({ ...t, genres: t.genres || [] }));
        if (list.length < ENOUGH && MORE[mood] && tmdb.configured()) {
            const hidden = own && own.store ? own.store.getFeedbackMap(who.link.profile.id) : new Map();
            const seen = new Set(sdk.profileHistory(raw, who.link.profile.id, Infinity, { playedOnly: true }).map((h) => h.id));
            const have = new Set(list.map((t) => t.id));
            const type = typeFilter === 'series' || (mood === 'anime' && typeFilter === 'all') ? 'series' : 'movie';
            const { only, ...query } = MORE[mood];
            const more = only && only !== type ? { items: [] }
                : await tmdb.discover({ type, kids: who.link.profile.isKid, page: 1, genres: [], minRating: 6.5, minVotes: 300, sort: 'popularity', ...query }).catch(() => ({ items: [] }));
            list = list.concat(more.items.filter((t) => !have.has(t.id) && !seen.has(t.id) && (hidden.get(t.id) || {}).signal !== -1));
        }
        return { mood, titles: list.filter(kidOk(who)).slice(0, MAX_TITLES).map(card) };
    }

    /** The titles this profile saved, newest first. */
    async function saved(body, who) {
        const items = sdk.savedItems(raw, who.link.profile.id)
            .filter((i) => ID_RE.test(i._id) && KINDS.includes(i.type) && (!KINDS.includes(body.type) || i.type === body.type))
            .sort((a, b) => (Date.parse(b._ctime || b._mtime || '') || 0) - (Date.parse(a._ctime || a._mtime || '') || 0));
        // a kids profile only ever saved what its own screens offered
        return { titles: items.slice(0, MAX_TITLES).map((i) => card({ id: i._id, type: i.type, name: i.name })) };
    }

    async function search(body, who) {
        const { items } = await tmdb.search(text(body.query, 100), { kids: who.link.profile.isKid });
        return { titles: items.slice(0, 24).map(card) };
    }

    async function title(body, who) {
        const { id, type } = titleOf(body);
        const ref = await tmdb.byImdb(id, type);
        if (!ref || ref.type !== type) fail(404, 'title_not_found', 'Cinema could not find that title.');
        const [d, going, episodes] = await Promise.all([
            tmdb.details(ref.kind, ref.tmdbId), upnext.continueFor(who.link.profile.id, [id]), type === 'series' ? upnext.episodesOf(who.link.profile.id, id) : [],
        ]);
        if (!kidOk(who)(d)) fail(403, 'not_for_kids_profile', 'This title is not for a kids profile.');
        const next = going[0] && ['resume', 'next'].includes(going[0].mode) ? going[0] : null;
        return {
            ...card({ ...d, id }), overview: d.overview, saved: savedIds(who).has(id), onServer: !!(library && (library.getByImdb(id) || {}).fileCount),
            resume: !!next && next.mode === 'resume', minutesLeft: next && next.mode === 'resume' ? Math.round(next.remainingMs / 60000) : null,
            season: next ? next.season ?? null : null, episode: next ? next.episode ?? null : null,
            episodes: episodes.map((e) => ({ season: e.season, episode: e.episode, name: e.title, airs: e.released, out: !!e.released && Date.parse(e.released) <= now(), watched: e.watched })),
        };
    }

    let marks = { key: null, at: 0, found: null };
    async function segmentsAt(np) {
        const skip = plugin('skip');
        if (!skip || !skip.segments || !np || !np.videoId) return [];
        const file = (/\/api\/downloads\/stream\/(lf_\d{1,12})(?:$|[/?#])/.exec(String(np.streamUrl || '')) || [])[1];
        const key = `${np.videoId} ${file || ''}`;
        // the app asks every few seconds, and a failed lookup is not cached by the plugin
        if (marks.key !== key || now() - marks.at > MARKS_TTL) marks = { key, at: now(), found: await skip.segments(np.videoId, file).catch(() => null) };
        const { found } = marks;
        return ((found && found.segments) || []).filter((s) => !np.durationMs || s.start * 1000 < np.durationMs)
            .map((s) => ({ type: s.type, start: s.start, end: np.durationMs ? Math.min(s.end || Infinity, np.durationMs / 1000) : s.end }));
    }

    /** The screens Cinema is open on, and what each is playing. */
    async function screens(_body, who) {
        const open = registry().listTargets(who.email).filter((t) => t.connected);
        return {
            screens: await Promise.all(open.map(async (t) => {
                const np = t.nowPlaying;
                const m = np && /^tt\d+:(\d+):(\d+)$/.exec(np.videoId || '');
                return {
                    id: t.id, name: t.name, desktop: t.isDesktop,
                    playing: np && t.state !== 'idle' ? {
                        id: ID_RE.test(np.metaId || '') ? np.metaId : null, type: np.type, title: np.showName || np.title, season: m ? Number(m[1]) : null, episode: m ? Number(m[2]) : null,
                        seconds: Math.round((np.timeMs || 0) / 1000), duration: Math.round((np.durationMs || 0) / 1000), paused: !!np.paused, loading: !!np.loading, volume: np.volume,
                        age: Math.max(0, Math.round((now() - np.updatedAt) / 1000)), segments: await segmentsAt(np),
                    } : null,
                };
            })),
        };
    }

    const screenOf = (body, who) => registry().listTargets(who.email).find((t) => t.id === body.screen && t.connected)
        || fail(409, 'screen_closed', 'Cinema is not open on that screen.');
    function send(screen, action, payload, who) {
        const r = registry().sendCommand(screen.id, action, payload, { login: who.email, name: 'HomeBot' });
        if (!r.ok || !r.delivered) fail(409, 'screen_closed', 'Cinema is not open on that screen.');
        return { ok: true };
    }

    function play(body, who) {
        const { id, type } = titleOf(body);
        const screen = screenOf(body, who);
        const whole = (v) => (Number.isInteger(v) && v >= 0 && v < 10000 ? v : undefined);
        const season = whole(body.season);
        const episode = whole(body.episode);
        const np = screen.nowPlaying;
        const same = np && screen.state !== 'idle' && np.videoId === (type === 'series' ? `${id}:${season}:${episode}` : id);
        if (same) return body.fromStart === true ? send(screen, 'seek', { timeMs: 0 }, who) : send(screen, 'resume', {}, who);
        return send(screen, 'playTitle', { id, type, ...(season !== undefined && episode !== undefined ? { season, episode } : {}), fromStart: body.fromStart === true }, who);
    }

    async function control(body, who) {
        const screen = screenOf(body, who);
        const number = (v, lo, hi) => (Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fail(400, 'bad_value', 'That value is not a number.'));
        if (body.action === 'seek') return send(screen, 'seek', { timeMs: Math.round(number(body.seconds, 0, 86400) * 1000) }, who);
        if (body.action === 'volume') return send(screen, 'setVolume', { volume: Math.round(number(body.volume, 0, 100)) }, who);
        if (Object.prototype.hasOwnProperty.call(COMMANDS, body.action)) return send(screen, COMMANDS[body.action], {}, who);
        return fail(400, 'unknown_command', 'The remote does not have that button.');
    }

    async function save(body, who) {
        if (!who.link.canAdd) fail(403, 'not_allowed', 'In Cinema, turn on saving under Settings, AI assistants.');
        const { id, type } = titleOf(body);
        const ref = await tmdb.byImdb(id, type);
        if (!ref || ref.type !== type) fail(404, 'title_not_found', 'Cinema could not find that title.');
        const d = await tmdb.details(ref.kind, ref.tmdbId);
        if (!kidOk(who)(d)) fail(403, 'not_for_kids_profile', 'This title is not for a kids profile.');
        sdk.saveItem(raw, who.link.profile.id, { id, type, name: d.name, poster: d.poster }, now());
        return { ok: true, saved: true };
    }

    /** "Not for me", or taking it back with undo: true. */
    function dismiss(body, who) {
        const { id, type } = titleOf(body);
        const own = plugin('foryou');
        if (!own || !own.store) fail(503, 'no_foryou', 'For you is switched off in Cinema.');
        own.store.setFeedback(who.link.profile.id, { imdbId: id, type, signal: body.undo === true ? 0 : -1 });
        return { ok: true };
    }

    return { home, foryou, saved, search, title, screens, play, control, save, dismiss };
}

module.exports = { createActions, ActionError };
