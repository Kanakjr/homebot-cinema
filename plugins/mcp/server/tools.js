'use strict';
// The tools an assistant gets. Everything here acts for the profile linked to the login.
// Never returned: emails, profile names, devices, file names or paths, release names, stream links.
// What the profile watches is returned only when its own switch is on.

const { kidSafe, chooseRelease, queueRelease, cleanStream, savedItems, saveItem, scopeLabel, profileHistory } = require('../../../server/sdk');

const ID_RE = /^tt\d{1,10}$/;
const SORTS = ['rating', 'popularity', 'votes', 'newest'];
const MAX_STREAMS = 400;
const MAX_SEASONS = 3;
const LIMITS = { add: 30, download: 10, follow: 5 };
const DAY = 24 * 3600 * 1000;
const SAME_PLAY = 6 * 3600 * 1000;
const STATUS = { resume: 'resume', next: 'next_episode', upcoming: 'not_aired_yet' };

const pad = (n) => String(n).padStart(2, '0');
const short = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);
const clamp = (v, lo, hi) => (v === undefined || v === null || v === '' || !Number.isFinite(Number(v)) ? undefined : Math.min(hi, Math.max(lo, Math.round(Number(v)))));
const kindOf = (v) => (v === 'movie' || v === 'series' ? v : undefined);

class ToolError extends Error {
    constructor(code, message, extra) {
        super(message);
        this.code = code;
        this.extra = extra;
    }
}
const fail = (code, message, extra) => { throw new ToolError(code, message, extra); };

// ---------- what the assistant is told ----------
const str = (description, extra = {}) => ({ type: 'string', description, ...extra });
const int = (description) => ({ type: 'integer', description });
const object = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const TYPE = str('movie or series', { enum: ['movie', 'series'] });
const IMDB = str('IMDb id from search_titles, discover_titles or similar_titles, e.g. tt0111161', { pattern: '^tt[0-9]+$' });
const read = (openWorld) => ({ readOnlyHint: true, openWorldHint: openWorld });
const write = (openWorld) => ({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: openWorld });

const DEFINITIONS = [
    { name: 'search_titles', title: 'Search titles', description: 'Find movies and series by name. Says whether each is saved in the library and already on the home server.', inputSchema: object({ query: str('Part of the title', { minLength: 2, maxLength: 100 }), type: TYPE }, ['query']), annotations: read(true) },
    { name: 'discover_titles', title: 'Discover titles', description: 'Recommendations by genre, rating, year and language.', inputSchema: object({ type: TYPE, genres: { type: 'array', items: { type: 'string' }, description: 'Genre names such as Comedy or Science Fiction; a title must match all' }, min_rating: { type: 'number', description: '0-10' }, year_from: int('Earliest year'), year_to: int('Latest year'), language: str('Original language code such as en, hi, ko'), sort: str('Order', { enum: SORTS }) }, ['type']), annotations: read(true) },
    { name: 'similar_titles', title: 'More like this', description: 'Titles that people who liked one title also liked.', inputSchema: object({ imdb_id: IMDB, type: TYPE }, ['imdb_id']), annotations: read(true) },
    { name: 'get_title', title: 'Title details', description: 'Facts about one title: overview, genres, rating, seasons, next episode, where it streams, and what the home server has of it.', inputSchema: object({ imdb_id: IMDB, type: TYPE }, ['imdb_id']), annotations: read(true) },
    { name: 'list_library', title: 'List the library', description: 'source "profile": titles saved in the linked profile. source "server": titles downloaded on the home server.', inputSchema: object({ source: str('profile (default) or server', { enum: ['profile', 'server'] }), query: str('Filter by name'), type: TYPE, limit: int('1-100, default 25'), offset: int('For the next page') }), annotations: read(false) },
    { name: 'get_downloads', title: 'Downloads', description: 'What is downloading now, what finished recently, and the free disk space.', inputSchema: object({}), annotations: read(false) },
    { name: 'continue_watching', title: 'Continue watching', description: 'What the linked profile is in the middle of: where to resume, or the next episode after the last one watched.', inputSchema: object({ limit: int('1-20, default 10') }), annotations: read(true) },
    { name: 'upcoming_episodes', title: 'Upcoming episodes', description: 'Episodes airing in the next two weeks (or in the last day) of shows the linked profile watches or saved.', inputSchema: object({}), annotations: read(true) },
    { name: 'watch_history', title: 'Watch history', description: 'What the linked profile has watched (or marked as watched), newest first, with the episodes. Titles only saved are not listed.', inputSchema: object({ days: int('Only the last N days'), query: str('Filter by name'), type: TYPE, limit: int('1-50, default 20') }), annotations: read(false) },
    { name: 'add_to_library', title: 'Save to library', description: 'Save a title to the library. Does not download anything.', inputSchema: object({ imdb_id: IMDB, type: TYPE }, ['imdb_id', 'type']), annotations: write(false) },
    { name: 'download_title', title: 'Download', description: 'Download one movie, or one episode of a series, to the home server and keep it. Uses disk space: ask the user first. For whole seasons or new episodes use follow_show.', inputSchema: object({ imdb_id: IMDB, type: TYPE, season: int('Series only'), episode: int('Series only'), quality_profile: str('A quality profile by name; omit for the default') }, ['imdb_id', 'type']), annotations: write(true) },
    { name: 'follow_show', title: 'Follow a show', description: 'Download episodes of a series automatically (admin only). Without "seasons": only episodes that air from now on. With "seasons": those whole seasons; the first call only counts the episodes, and nothing starts until you call again with confirm: true after asking the user.', inputSchema: object({ imdb_id: IMDB, seasons: { type: 'array', items: { type: 'integer' }, maxItems: MAX_SEASONS }, confirm: { type: 'boolean' } }, ['imdb_id']), annotations: write(true) },
];

const INSTRUCTIONS = 'HomeBot Cinema is the household\'s own media server. Use the IMDb ids that search and discovery return. "Save" (add_to_library) only bookmarks a title; "download" fetches it to the server. Ask the user before downloading or following anything. For what they are watching, what comes next and what they watched, use continue_watching, upcoming_episodes and watch_history.';

function createTools({ tmdb, library, downloads, sentinel, quality, probeMany, raw, db, links, adminFor, fetchMeta, fetchStreams, upnext, plays, region = 'IN', now = () => Date.now() }) {
    const inFlight = new Set();

    const adultOnly = (who) => { if (who.link.profile.isKid) fail('not_for_kids_profile', 'This is not available for a kids profile.'); };
    const allowed = (who, key, message) => { if (!who.link[key]) fail('not_allowed', message); };
    const underLimit = (who, kind) => { if (!links.underDailyLimit(who.email, kind, LIMITS[kind])) fail('daily_limit', `The daily limit for this (${LIMITS[kind]}) is reached. Try again tomorrow, or use the app.`); };
    const imdbId = (a) => {
        const id = String(a.imdb_id || '').trim();
        if (!ID_RE.test(id)) fail('bad_imdb_id', 'imdb_id must look like tt0111161.');
        return id;
    };
    const savedIds = (who) => new Set(savedItems(raw, who.link.profile.id).map((i) => i._id));

    // what a list of TMDB results looks like to the assistant
    function cards(items, who) {
        const saved = savedIds(who);
        const onServer = who.link.profile.isKid ? null : library.imdbIdsOnServer();
        return items.map((it) => ({
            imdb_id: it.id, type: it.type, title: it.name, year: it.year, rating: it.rating, overview: short(it.overview, 200),
            in_library: saved.has(it.id), ...(onServer ? { on_server: onServer.has(it.id) } : {}),
        }));
    }

    /** TMDB's facts about one id, refusing a kids profile what it may not see. type: the kind it must be, if given. */
    async function lookUp(id, type, who) {
        const ref = await tmdb.byImdb(id, type);
        if (!ref || (type && ref.type !== type)) fail('title_not_found', type ? `No ${type} with that IMDb id.` : 'No title with that IMDb id.');
        const d = await tmdb.details(ref.kind, ref.tmdbId, region);
        if (who.link.profile.isKid && !kidSafe(d.type, d.genreIds)) fail('not_for_kids_profile', 'This title is not available for a kids profile.');
        return d;
    }

    // Cinemeta knows every episode and its air date; TMDB's name and poster are enough for a movie
    async function episodes(id) {
        try {
            const m = await fetchMeta('series', id);
            return Array.isArray(m && m.videos) ? m.videos : [];
        } catch (_) {
            return [];
        }
    }
    const aired = (video) => !video.released || Date.parse(video.released) <= now();

    async function searchTitles(a, who) {
        const r = await tmdb.search(String(a.query || ''), { type: kindOf(a.type), kids: who.link.profile.isKid });
        return { titles: cards(r.items.slice(0, 8), who) };
    }

    async function discoverTitles(a, who) {
        const type = a.type === 'series' ? 'series' : 'movie';
        try {
            const r = await tmdb.discover({
                type, kids: who.link.profile.isKid, region, page: 1,
                genres: Array.isArray(a.genres) ? a.genres.slice(0, 4).map(String) : [],
                minRating: a.min_rating === undefined ? undefined : Math.min(10, Math.max(0, Number(a.min_rating) || 0)),
                minVotes: 200, yearFrom: clamp(a.year_from, 1900, 2100), yearTo: clamp(a.year_to, 1900, 2100),
                lang: /^[a-z]{2,3}$/.test(a.language || '') ? a.language : undefined,
                sort: SORTS.includes(a.sort) ? a.sort : 'rating',
            });
            return { total_matches: r.total, titles: cards(r.items.slice(0, 10), who) };
        } catch (e) {
            if (!/^unknown_genre/.test(e.message)) throw e;
            const options = await tmdb.options(region);
            return fail('unknown_genre', 'That genre name is not known.', { valid_genres: options.genres[type].map((g) => g.name) });
        }
    }

    async function similarTitles(a, who) {
        const id = imdbId(a);
        const title = await lookUp(id, kindOf(a.type), who);
        const r = await tmdb.similarFor(id, title.type, { limit: 12 });
        const items = who.link.profile.isKid ? r.items.filter((i) => kidSafe(i.type, i.genreIds)) : r.items;
        return { titles: cards(items.slice(0, 10), who) };
    }

    async function getTitle(a, who) {
        const id = imdbId(a);
        const d = await lookUp(id, kindOf(a.type), who);
        const out = {
            imdb_id: id, type: d.type, title: d.name, year: d.year, tagline: d.tagline, overview: d.overview, rating: d.rating,
            genres: d.genres, runtime_min: d.runtimeMin, language: d.language, status: d.status, seasons: d.seasons, episodes: d.episodes,
            next_episode: d.nextEpisode, streaming_in: d.streamingIn, free_in: d.freeIn, rent_or_buy_in: d.rentOrBuyIn, region: d.region,
            in_library: savedIds(who).has(id),
        };
        if (who.link.profile.isKid) return out;
        const lib = library.getByImdb(id);
        out.on_server = !!(lib && lib.fileCount > 0);
        if (out.on_server && lib.seasons) out.on_server_episodes = lib.seasons.map((s) => ({ season: s.season, episodes: s.episodes.length }));
        const monitor = sentinel.getMonitored().find((m) => m.imdbId === id);
        if (monitor) out.following = scopeLabel(monitor.scope);
        return out;
    }

    function listLibrary(a, who) {
        const limit = clamp(a.limit, 1, 100) || 25;
        const offset = clamp(a.offset, 0, 100000) || 0;
        const query = short(a.query, 60).toLowerCase();
        const type = kindOf(a.type);
        if (a.source === 'server') {
            adultOnly(who);
            const r = library.list({ q: query || undefined, type, sort: 'recent' });
            return {
                total: r.items.length,
                titles: r.items.slice(offset, offset + limit).map((i) => ({
                    imdb_id: i.imdbId || null, type: i.type, title: i.title, year: i.year,
                    ...(i.type === 'series' ? { seasons: i.seasons, episodes: i.episodeCount } : {}),
                })),
            };
        }
        const onServer = who.link.profile.isKid ? null : library.imdbIdsOnServer();
        const items = savedItems(raw, who.link.profile.id)
            .filter((i) => ID_RE.test(String(i._id)) && kindOf(i.type) && (!type || i.type === type) && (!query || String(i.name || '').toLowerCase().includes(query)))
            .sort((x, y) => String(y._mtime || '').localeCompare(String(x._mtime || '')));
        return {
            total: items.length,
            titles: items.slice(offset, offset + limit).map((i) => ({ imdb_id: i._id, type: i.type, title: short(i.name, 120), ...(onServer ? { on_server: onServer.has(i._id) } : {}) })),
        };
    }

    async function getDownloads(_a, who) {
        adultOnly(who);
        const list = await downloads.listDownloads();
        // only records tied to an IMDb id: a title typed in by hand can be a release name
        const rows = (items, n) => (items || []).filter((d) => ID_RE.test(String(d.imdbId || ''))).slice(0, n).map((d) => {
            const lib = library.getByImdb(d.imdbId);
            const tag = d.season && d.episode ? ` S${pad(d.season)}E${pad(d.episode)}` : '';
            return {
                imdb_id: d.imdbId, title: `${short((lib && lib.title) || d.showTitle || d.title, 90)}${lib || d.showTitle ? tag : ''}`,
                status: d.status, progress_pct: Math.round((Number(d.progress) || 0) * 100), ...(d.eta > 0 ? { eta_seconds: d.eta } : {}),
            };
        });
        return { active: rows(list.active, 10), recently_completed: rows(list.completed, 5), ...(list.disk ? { free_gb: list.disk.freeGB } : {}) };
    }

    // what somebody watches goes to the assistant's company as part of the chat, so it has its own switch
    const mayWatch = (who) => allowed(who, 'canHistory', 'Watching activity is switched off for this assistant. Turn on "Let it see what you watch" in Settings, AI assistants.');

    // whether the server holds a movie or this episode (a kids profile is not told)
    function serverFlag(who) {
        if (who.link.profile.isKid) return () => ({});
        const episodeIds = new Set(library.episodeIds());
        return (id, videoId) => ({ on_server: videoId && videoId !== id ? episodeIds.has(videoId) : !!(library.getByImdb(id) || {}).fileCount });
    }

    async function continueWatching(a, who) {
        mayWatch(who);
        const items = await upnext.continueWatching(who.link.profile.id, { limit: clamp(a.limit, 1, 20) || 10 });
        const flag = serverFlag(who);
        return {
            titles: items.map((i) => ({
                imdb_id: i.id, type: i.type, title: short(i.name, 120), status: STATUS[i.mode],
                ...(i.season === null || i.season === undefined ? {} : { season: i.season, episode: i.episode }),
                ...(i.next && i.next.title ? { episode_title: i.next.title } : {}),
                ...(i.mode === 'resume' ? { minutes_left: Math.round(i.remainingMs / 60000), progress_pct: Math.round(i.progress * 100) } : {}),
                ...(i.mode === 'upcoming' && i.next.released ? { airs: i.next.released } : {}),
                ...(i.lastWatched ? { last_watched: i.lastWatched } : {}),
                ...flag(i.id, i.videoId),
            })),
        };
    }

    async function upcomingEpisodes(_a, who) {
        mayWatch(who);
        const items = await upnext.upcoming(who.link.profile.id);
        const flag = serverFlag(who);
        return {
            episodes: items.map((e) => ({
                imdb_id: e.metaId, title: short(e.name, 120), season: e.season, episode: e.episode,
                ...(e.title ? { episode_title: e.title } : {}), airs: e.released, aired: Date.parse(e.released) <= now(), ...flag(e.metaId, e.videoId),
            })),
        };
    }

    function watchHistory(a, who) {
        mayWatch(who);
        const profileId = who.link.profile.id;
        const days = clamp(a.days, 1, 3650);
        const since = days ? now() - days * DAY : 0;
        const byId = new Map();
        const entry = (id, type) => {
            if (!byId.has(id)) byId.set(id, { id, type, title: '', at: 0, ms: 0, season: null, episode: null, episodes: new Set(), finished: null });
            return byId.get(id);
        };
        const tag = (season, episode) => (season === null || season === undefined || episode === null || episode === undefined ? null : `S${pad(season)}E${pad(episode)}`);

        // the app's play log (30 s of real watching or more), newest first. Always with the profile: without one it is everyone's
        const log = plays ? plays() : null;
        for (const p of log ? log.history({ profileId, limit: 1000 }).items : []) {
            const at = Date.parse(p.startedAt);
            // no IMDb id: a file opened by hand, whose name can be a release name
            if (!ID_RE.test(String(p.metaId)) || !kindOf(p.type) || !(at >= since)) continue;
            const e = entry(p.metaId, p.type);
            e.title = e.title || p.name;
            e.ms += Number(p.watchedMs) || 0;
            if (tag(p.season, p.episode)) e.episodes.add(tag(p.season, p.episode));
            if (at > e.at) Object.assign(e, { at, season: p.season, episode: p.episode });
        }
        // and the synced library, which also has what was played on a device that does not report plays
        for (const h of profileHistory(raw, profileId, 1000, { playedOnly: true })) {
            if (h.lastWatched < since) continue;
            const e = entry(h.id, h.type);
            e.title = h.name || e.title;
            // the library is stamped all through a play and may already point at the following episode, so the log's
            // episode stands unless the library saw a clearly later play
            if (h.lastWatched > e.at) {
                if (e.season === null || h.lastWatched - e.at > SAME_PLAY) Object.assign(e, { season: h.season, episode: h.episode });
                e.at = h.lastWatched;
            }
            // the app counts finishes across a whole series, so only a movie can be called finished
            if (h.type === 'movie') e.finished = h.finished;
        }

        const query = short(a.query, 60).toLowerCase();
        const type = kindOf(a.type);
        const items = [...byId.values()]
            .filter((e) => (!type || e.type === type) && (!query || String(e.title).toLowerCase().includes(query)))
            .sort((x, y) => y.at - x.at);
        return {
            total: items.length,
            titles: items.slice(0, clamp(a.limit, 1, 50) || 20).map((e) => ({
                imdb_id: e.id, type: e.type, title: short(e.title, 120), last_watched: new Date(e.at).toISOString(),
                ...(tag(e.season, e.episode) ? { season: e.season, episode: e.episode } : {}),
                ...(e.episodes.size ? { episodes_played: [...e.episodes].slice(0, 10) } : {}),
                ...(e.ms >= 60000 ? { minutes_watched: Math.round(e.ms / 60000) } : {}),
                ...(e.finished === null ? {} : { finished: e.finished }),
            })),
        };
    }

    async function addToLibrary(a, who) {
        allowed(who, 'canAdd', 'Saving titles is switched off for this assistant (Settings, AI assistants).');
        const id = imdbId(a);
        const type = kindOf(a.type) || fail('type_required', 'type must be movie or series.');
        const d = await lookUp(id, type, who);
        underLimit(who, 'add');
        const status = saveItem(raw, who.link.profile.id, { id, type, name: d.name, poster: d.poster }, now());
        if (status === 'added') {
            links.count(who.email, 'add');
            db.audit(who.email, who.link.profile.id, 'mcp.library.add', { imdbId: id });
        }
        return { status, title: d.name, note: status === 'added' ? 'It appears in the app the next time it loads.' : undefined };
    }

    async function downloadTitle(a, who) {
        adultOnly(who);
        allowed(who, 'canDownload', 'Downloading is switched off for this assistant (Settings, AI assistants).');
        const id = imdbId(a);
        const type = kindOf(a.type) || fail('type_required', 'type must be movie or series.');
        let season = null;
        let episode = null;
        let videoId = id;
        if (type === 'series') {
            season = clamp(a.season, 0, 200);
            episode = clamp(a.episode, 1, 2000);
            if (season === undefined || episode === undefined) fail('episode_required', 'Give season and episode. For whole seasons or new episodes use follow_show.');
            videoId = `${id}:${season}:${episode}`;
            if (library.episodeIds().includes(videoId)) return { status: 'already_on_server' };
        } else {
            const lib = library.getByImdb(id);
            if (lib && lib.fileCount > 0) return { status: 'already_on_server' };
        }
        const d = await lookUp(id, type, who);
        if (type === 'series') {
            const videos = await episodes(id);
            const video = videos.find((v) => Number(v.season) === season && Number(v.episode ?? v.number) === episode);
            if (videos.length && !video) fail('episode_not_found', 'That episode does not exist.');
            if (video && !aired(video)) fail('not_released_yet', `It airs on ${String(video.released).slice(0, 10)}.`);
        }
        const title = type === 'series' ? `${d.name} - S${pad(season)}E${pad(episode)}` : d.name;
        if (inFlight.has(videoId)) return { status: 'already_downloading', title };
        inFlight.add(videoId);
        try {
            const current = await downloads.checkMedia(videoId);
            if (current && current.status) return { status: current.downloaded ? 'already_downloaded' : 'already_downloading', title };
            underLimit(who, 'download');

            const wanted = short(a.quality_profile, 60).toLowerCase();
            const profile = (wanted && quality.list().find((p) => p.name.toLowerCase() === wanted)) || quality.getDefault();
            const streams = (await fetchStreams(type, videoId)).slice(0, MAX_STREAMS).map(cleanStream);
            if (!streams.length) fail('nothing_found', 'No release is available for it yet.');
            let chosen;
            let meta;
            try {
                chosen = await chooseRelease({ profile, streams, type, probeMany });
                meta = { type, title, showTitle: type === 'series' ? d.name : undefined, imdbId: id, mediaId: videoId, season, episode, poster: d.poster, year: d.year };
                await queueRelease({ picked: chosen.r.picked, meta, profile, downloadsManager: downloads, db, login: { email: who.email }, action: 'mcp.download' });
            } catch (e) {
                if (e.body && e.body.error === 'no_match') fail('no_match', `Nothing matches the "${profile.name}" quality profile.`);
                if (e.body && e.body.error === 'no_live_swarm') fail('no_live_source', 'None of the matching releases has working peers right now. Try again later.');
                throw e;
            }
            links.count(who.email, 'download');
            const saved = who.link.canAdd ? saveItem(raw, who.link.profile.id, { id, type, name: d.name, poster: d.poster }, now()) : null;
            const info = chosen.r.picked.info;
            return { status: 'download_started', title, resolution: info.resolution, size_gb: info.sizeGB, quality_profile: profile.name, in_library: !!saved };
        } finally {
            inFlight.delete(videoId);
        }
    }

    async function followShow(a, who) {
        adultOnly(who);
        allowed(who, 'canFollow', 'Following shows is switched off for this assistant (Settings, AI assistants).');
        // checked on every call: losing admin rights takes effect at once
        if (!adminFor(who.email, who.link.profile.id)) fail('admin_only', 'Only an admin can set up automatic downloads.');
        const id = imdbId(a);
        const d = await lookUp(id, 'series', who);
        const seasons = [...new Set((Array.isArray(a.seasons) ? a.seasons : []).map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= 200))].sort((x, y) => x - y);
        if (seasons.length > MAX_SEASONS) fail('too_many_seasons', `At most ${MAX_SEASONS} seasons at a time.`);
        const existing = sentinel.getMonitored().find((m) => m.imdbId === id);
        const already = () => ({ status: 'already_following', title: d.name, following: scopeLabel(existing.scope) });
        if (existing && existing.scope.mode === 'all') return already();

        let scope = { mode: 'new' };
        let count = 0;
        if (seasons.length) {
            // a monitor cannot be both: seasons would end "new episodes" for every later season
            if (existing && existing.scope.mode === 'new') fail('would_stop_new_episodes', 'This show is followed for new episodes, and picking seasons would end that. Change it in the app, or download single episodes.');
            const covered = existing && existing.scope.mode === 'seasons' ? existing.scope.seasons : [];
            const extra = seasons.filter((s) => !covered.includes(s));
            if (!extra.length) return already();
            const onServer = new Set(library.episodeIds());
            count = (await episodes(id)).filter((v) => extra.includes(Number(v.season)) && aired(v) && !onServer.has(`${id}:${v.season}:${v.episode ?? v.number}`)).length;
            scope = { mode: 'seasons', seasons: [...new Set([...covered, ...seasons])].sort((x, y) => x - y) };
            if (a.confirm !== true) {
                return {
                    status: 'needs_confirmation', title: d.name, episodes_to_download: count, would_follow: scopeLabel(scope),
                    ...(existing ? { replaces: scopeLabel(existing.scope) } : {}),
                    note: 'Nothing has started. Tell the user the number of episodes, and call again with confirm: true if they agree.',
                };
            }
        } else if (existing) {
            return already();
        }
        underLimit(who, 'follow');
        // called on the object: core wraps addMonitored for live updates after plugins have loaded
        sentinel.addMonitored({ imdbId: id, title: d.name, poster: d.poster, scope });
        links.count(who.email, 'follow');
        db.audit(who.email, who.link.profile.id, 'mcp.follow', { imdbId: id, scope });
        return { status: 'following', title: d.name, following: scopeLabel(scope), ...(seasons.length ? { episodes_to_download: count } : {}) };
    }

    const handlers = {
        search_titles: searchTitles, discover_titles: discoverTitles, similar_titles: similarTitles, get_title: getTitle,
        list_library: listLibrary, get_downloads: getDownloads,
        continue_watching: continueWatching, upcoming_episodes: upcomingEpisodes, watch_history: watchHistory,
        add_to_library: addToLibrary, download_title: downloadTitle, follow_show: followShow,
    };

    /** Runs one tool for a login: { result, isError }. A refusal says why in one sentence; other failures stay vague. */
    async function run(name, args, email) {
        try {
            const link = links.get(email);
            if (!link) fail('not_linked', 'Open HomeBot Cinema, choose your profile, and link it under Settings, AI assistants.');
            links.used(email);
            return { result: await handlers[name](args, { email, link }), isError: false };
        } catch (e) {
            if (e instanceof ToolError) return { result: { error: e.code, message: e.message, ...(e.extra || {}) }, isError: true };
            return { result: { error: 'failed', message: 'That did not work on the server. Try again later.' }, isError: true, cause: e };
        }
    }

    return { run };
}

module.exports = { createTools, DEFINITIONS, INSTRUCTIONS, LIMITS };
