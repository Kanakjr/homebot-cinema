'use strict';
// For You for a profile that has a base taste profile (base.js). Pure functions.
// The base decides the rows and their order. Behaviour (watches, likes) is damped by how much of it there is and capped,
// so a like or two cannot swing the page: it moves a lane's weight by a few percent and reorders titles inside it.

const { LANES } = require('./base');
const { buildTasteProfile, diversify, stripInternal, deterministicJitter } = require('./engine');
const { kidSafe } = require('../../../server/sdk');

const DAY = 24 * 3600 * 1000;
const SIGNAL_HALF_LIFE_DAYS = 180;
const SIGNAL_DAMPING = 12; // signals needed before behaviour counts half
const MAX_LANE_SHIFT = 0.35; // the most behaviour can move a lane's weight, either way
const MAX_BEHAVIOUR = 0.2; // the most behaviour can add to a title's score
const TOP_PICKS = 20;
const PER_ROW = 18;
const MIN_ROW = 3;
const HOT_ROW = 32;
const LIVE_ACTION_LANES = ['epic', 'journeys', 'comedy'];
const FORMAT_PATTERN = {
    episode: ['series', 'series', 'movie', 'series', 'movie'],
    movie: ['movie', 'movie', 'series', 'movie', 'series'],
    mix: ['series', 'movie'],
};

const lower = (s) => String(s || '').toLowerCase();
const clamp01 = (n) => Math.max(0, Math.min(1, n));
const genreNames = (item) => (item.genres || []).map((g) => (typeof g === 'object' ? g.name : g)).filter(Boolean);
const keywordNames = (item) => (item.keywords || []).map((k) => lower(typeof k === 'object' ? k.name : k));
const isAnime = (item, genres) => item.language === 'ja' && genres.includes('Animation');

function passesGate(lane, item, genres, keywords) {
    if (lane.language && item.language !== lane.language) return false;
    if (lane.id !== 'anime' && lane.id !== 'hindi' && isAnime(item, genres)) return false;
    if (lane.id !== 'docs' && genres.includes('Documentary')) return false;
    if (lane.id !== 'horror' && lane.id !== 'minds' && lane.id !== 'loops' && genres.includes('Horror')) return false;
    if (LIVE_ACTION_LANES.includes(lane.id) && genres.includes('Animation')) return false;
    if (lane.id === 'comedy' && genres.includes('Thriller')) return false;
    if (lane.id === 'loops' && genres.includes('Horror')) return false;
    if (lane.id === 'docs' && genres.includes('Music')) return false; // concert films and band documentaries
    if (!lane.gate) return true;
    return lane.gate.some((g) => genres.includes(g)) || (lane.gateKeywords || []).some((k) => keywords.includes(k));
}

function matchesLane(lane, item, genres, keywords) {
    if (lane.id === 'hindi') return item.language === 'hi';
    if ((lane.genres || []).some((g) => genres.includes(g))) return true;
    if ((lane.keywords || []).some((k) => keywords.includes(k))) return true;
    return !!lane.acclaimed && item.rating >= lane.acclaimed.rating && item.votes >= lane.acclaimed.votes;
}

/** Which favourites each lane was told about, and what sits near them in TMDB's "people also liked" graph. */
function anchorGraph(base, titlesById) {
    const edges = new Map(); // imdb id -> Map(lane id -> [favourite names])
    // "want to watch" is not taste yet: it shapes a lane only when the profile says which one
    // an allowed exception (a reality show in a profile that skips reality) is a favourite, not a kind of thing to find more of
    for (const anchor of [...base.anchors, ...base.wants.filter((w) => w.lane)].filter((t) => !base.allow.includes(t.id))) {
        const meta = titlesById.get(anchor.id);
        if (!meta) continue;
        const genres = genreNames(meta);
        const keywords = keywordNames(meta);
        const laneIds = anchor.lane
            ? [anchor.lane]
            : LANES.filter((l) => passesGate(l, meta, genres, keywords) && matchesLane(l, meta, genres, keywords)).map((l) => l.id);
        for (const cid of meta.recs || []) {
            const byLane = edges.get(cid) || new Map();
            for (const laneId of laneIds) {
                const names = byLane.get(laneId) || [];
                names.push(meta.name || anchor.name);
                byLane.set(laneId, names);
            }
            edges.set(cid, byLane);
        }
    }
    return edges;
}

/** Why a title must not be recommended to this profile, or null. */
function blockedBy(base, item, genres, keywords, { trending = false, chart = false } = {}) {
    const a = base.answers;
    if (base.allow.includes(item.id)) return null;
    if (a.never.includes('reality') && genres.includes('Reality')) return 'reality';
    if (genres.includes('Talk') || genres.includes('News') || genres.includes('Soap') || genres.includes('Kids')) return 'format';
    if (a.never.includes('horror') && genres.includes('Horror')) return 'horror';
    if (a.never.includes('gore') && (keywords.includes('gore') || keywords.includes('slasher'))) return 'gore';
    if (genres.includes('Horror') && !a.horrorStyles.includes('slasher') && keywords.includes('slasher')) return 'slasher';
    if (genres.includes('Documentary') && (a.docs === 'none' || (a.docs === 'series' && item.type !== 'series') || (a.docs === 'films' && item.type !== 'movie'))) return 'docs';
    // a chart row lists what is streaming, whatever its language or vote count
    if (chart) return a.hindi === 'none' && item.language === 'hi' ? 'language' : null;
    if (item.language === 'hi' || item.language === 'ta' || item.language === 'te' || item.language === 'ml') {
        if (a.hindi === 'none' && item.language === 'hi') return 'language';
        const listed = item.language === 'hi' ? a.hindi === 'all' : a.languages.includes(item.language);
        // Hindi and other Indian titles: only the big ones unless asked for more. TMDB has few votes on them, so the bar is low.
        const big = item.type === 'series' ? item.votes >= 150 && item.rating >= 7 : item.votes >= 400 && item.rating >= 6.8;
        if (!listed && !big && !(trending && item.language === 'hi')) return 'small-indian';
    } else if (item.language && !a.languages.includes(item.language) && item.votes < (trending ? 200 : 1500)) {
        return 'language';
    }
    return null;
}

/** Lane weights after behaviour: at most MAX_LANE_SHIFT either way, and only slowly. */
function laneWeights(base, signals, titlesById, edges) {
    const evidence = new Map();
    for (const s of signals) {
        const meta = titlesById.get(s.id);
        if (!meta) continue;
        const genres = genreNames(meta);
        const keywords = keywordNames(meta);
        for (const lane of LANES) {
            if (!base.lanes[lane.id] || !passesGate(lane, meta, genres, keywords)) continue;
            if (!matchesLane(lane, meta, genres, keywords) && !(edges.get(s.id) || new Map()).has(lane.id)) continue;
            evidence.set(lane.id, (evidence.get(lane.id) || 0) + s.value);
        }
    }
    const out = new Map();
    for (const lane of LANES) {
        const w = base.lanes[lane.id];
        if (!w) continue;
        const e = evidence.get(lane.id) || 0;
        out.set(lane.id, w * (1 + MAX_LANE_SHIFT * (e / (Math.abs(e) + SIGNAL_DAMPING))));
    }
    return out;
}

function behaviourSignals({ history, feedbackMap, now }) {
    const fade = (ts) => Math.pow(0.5, Math.max(0, (now - (ts || now)) / DAY) / SIGNAL_HALF_LIFE_DAYS);
    const signals = [];
    for (const [id, fb] of feedbackMap.entries()) signals.push({ id, value: fb.signal * fade(fb.updatedAt) });
    for (const h of history) {
        if (feedbackMap.has(h.id)) continue;
        if (h.finished || h.everFinished) signals.push({ id: h.id, value: 0.5 * fade(h.lastWatched) });
        else if (h.progress !== null && h.progress >= 0.15) signals.push({ id: h.id, value: 0.3 * fade(h.lastWatched) });
    }
    return signals;
}

function behaviourAffinity(item, genres, keywords, taste) {
    const share = (map, key, max) => Math.max(0, (map.get(key) || { weight: 0 }).weight) / max;
    const mean = (values) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0);
    const genre = mean(genres.map((g) => share(taste.genres, `g:${lower(g)}`, taste.maxGenre)));
    const theme = Math.min(1, keywords.reduce((n, k) => n + share(taste.keywords, `k:${k}`, taste.maxKeyword), 0) / 2);
    const graph = Math.min(1, (taste.neighbors.get(item.id) || []).reduce((n, e) => n + e.weight, 0) / 3);
    return clamp01(genre * 0.4 + theme * 0.3 + graph * 0.3);
}

function scoreTitle(item, env, { trending = false, wanted = false, chart = false } = {}) {
    const { base, isKid, taste, confidence, edges, weights, peopleTitles, tagged, onServerSet, seedSalt, excluded, year } = env;
    if (!item || !item.id || !item.poster || !item.name || excluded.has(item.id)) return null;
    if (item.year && item.year > year) return null;
    const genres = genreNames(item);
    const keywords = keywordNames(item);
    if (isKid && (item.kidSafe === false || !kidSafe(item.type, item.genreIds || []))) return null;
    if (!wanted && blockedBy(base, item, genres, keywords, { trending, chart })) return null;

    const myEdges = edges.get(item.id) || new Map();
    let lane = null;
    let laneFit = 0;
    let near = null;
    for (const l of LANES) {
        const weight = weights.get(l.id);
        if (!weight || !passesGate(l, item, genres, keywords)) continue;
        const names = myEdges.get(l.id) || [];
        const found = (tagged[l.id] || []).includes(item.id);
        const fit = (found || matchesLane(l, item, genres, keywords) ? 0.45 : 0) + (found ? 0.2 : 0) + (names.length ? Math.min(0.55, 0.45 + 0.05 * (names.length - 1)) : 0);
        if (fit >= 0.35 && fit * weight > laneFit) {
            lane = l.id;
            laneFit = fit * weight;
            near = names[0] || null;
        }
    }

    const person = base.people.find((p) => {
        if ((peopleTitles[p.name] || []).includes(item.id)) return true;
        const credits = p.role === 'director' ? item.directors : (item.cast || []);
        return (credits || []).some((c) => c && lower(c.name) === lower(p.name));
    }) || null;

    const rating = Math.max(0, ((Number(item.rating) || 6) - 5.5) / 3.5);
    const confident = Math.min(1, Math.log10((Number(item.votes) || 0) + 1) / 3.5);
    let score = laneFit * 0.7 + (person ? 0.2 : 0) + rating * confident * 0.35;
    score += MAX_BEHAVIOUR * confidence * behaviourAffinity(item, genres, keywords, taste);

    const romance = genres.includes('Romance');
    if (romance && base.answers.never.includes('romance')) score -= 0.3;
    if (base.answers.pace === 'fast' && (keywords.includes('slow burn') || (item.type === 'movie' && item.runtimeMin > 165))) score -= 0.1;
    if (base.answers.pace === 'fast' && item.year && item.year < 1990) score -= 0.08;
    const onServer = onServerSet.has(item.id);
    if (onServer) score += 0.05;
    score += deterministicJitter(`${seedSalt}:${item.id}`) * 0.05;

    const laneDef = LANES.find((l) => l.id === lane);
    const reasons = [];
    if (near) reasons.push(`Because you love ${near}`);
    if (person) reasons.push(person.role === 'director' ? `Directed by ${person.name}` : `With ${person.name}`);
    if (trending) reasons.unshift('Talked about right now');
    if (laneDef) reasons.push(laneDef.title);
    if (onServer) reasons.push('On your server');

    return {
        id: item.id, tmdbId: item.tmdbId, type: item.type, name: item.name, year: item.year, poster: item.poster,
        backdrop: item.backdrop || null, rating: item.rating, votes: item.votes, popularity: item.popularity, language: item.language,
        runtimeMin: item.runtimeMin || null, overview: item.overview || '', genres, genreIds: item.genreIds || [],
        directors: item.directors || [], onServer, score: Math.round(score * 1000) / 1000,
        matchPct: Math.max(60, Math.min(99, Math.round(62 + score * 34))),
        reasons: reasons.slice(0, 3), feedback: taste.likedIds.has(item.id) ? 1 : 0,
        lane, person: person ? person.name : null, romance,
    };
}

/** Everything scoring needs, computed once per request. */
function prepare({ base, isKid = false, history = [], saved = [], feedbackMap = new Map(), titlesById = new Map(), genreByKey = new Map(),
    peopleTitles = {}, tagged = {}, onServerSet = new Set(), excludeIds = [], seedSalt = 0, now = Date.now() }) {
    const taste = buildTasteProfile({ history, saved, feedbackMap, titlesById, genreByKey, excludeIds, now });
    const signals = behaviourSignals({ history, feedbackMap, now });
    const amount = signals.reduce((n, s) => n + Math.abs(s.value), 0);
    const edges = anchorGraph(base, titlesById);
    const excluded = new Set([...taste.watchedIds, ...taste.dismissedIds, ...base.anchors.map((t) => t.id), ...base.quit.map((t) => t.id)]);
    return {
        base, isKid, taste, edges, peopleTitles, tagged, onServerSet, seedSalt, excluded,
        confidence: amount / (amount + SIGNAL_DAMPING),
        weights: laneWeights(base, signals, titlesById, edges),
        year: new Date(now).getUTCFullYear(),
    };
}

/** Top Picks: lanes take turns in proportion to their weight, series and movies in the chosen mix, one slot in N trending. */
function topPicks(scored, trending, env) {
    const { base, weights } = env;
    const picked = [];
    const used = new Set();
    const share = base.answers.trending;
    const every = share > 0 ? Math.round(1 / share) : 0;
    const pattern = FORMAT_PATTERN[base.answers.evening];
    const queues = new Map([...weights.keys()].map((id) => [id, scored.filter((c) => c.lane === id)]));
    const credit = new Map([...weights.keys()].map((id) => [id, 0]));
    const total = [...weights.values()].reduce((a, b) => a + b, 0);
    let romance = 0;
    let own = 0;
    // on a shared screen horror keeps its own row but stays out of the first one
    const free = (c) => !used.has(c.id) && !c.feedback && !(c.romance && romance >= 1) && !(base.answers.scope === 'shared' && c.genres.includes('Horror'));
    const take = (c) => {
        used.add(c.id);
        if (c.romance) romance++;
        picked.push(c);
    };

    while (picked.length < TOP_PICKS) {
        if (every && (picked.length + 1) % every === 0) {
            const hot = trending.find(free);
            if (hot) { take(hot); continue; }
        }
        const format = pattern[own % pattern.length];
        const open = [...queues.keys()].filter((id) => queues.get(id).some(free));
        if (!open.length) {
            const rest = scored.find(free);
            if (!rest) break;
            take(rest);
            continue;
        }
        for (const id of open) credit.set(id, credit.get(id) + weights.get(id));
        // the lane that is furthest behind its share, preferring one that has the wanted format
        const has = (id) => queues.get(id).some((c) => free(c) && c.type === format);
        const byCredit = [...open].sort((a, b) => credit.get(b) - credit.get(a));
        const laneId = byCredit.find(has) || byCredit[0];
        credit.set(laneId, credit.get(laneId) - total);
        const queue = queues.get(laneId);
        take(queue.find((c) => free(c) && c.type === format) || queue.find(free));
        own++;
    }
    return picked;
}

/**
 * "Trending in Hindi", straight from the list of what is popular now. A favourite with new episodes or a title on the
 * want list belongs here, and new titles have few votes, so none of the recommendation bars apply. Hidden and
 * given-up titles, films already watched, and what the profile never wants still stay out.
 */
function hotPicks(hot, titlesById, env, { horror = false } = {}) {
    const { base } = env;
    if (!base.lanes.hindi || base.answers.hindi === 'none') return [];
    const gone = new Set([...env.taste.dismissedIds, ...base.quit.map((t) => t.id)]);
    const out = [];
    for (const { id, on } of hot.filter((h) => !!h.horror === horror)) {
        const item = titlesById.get(id);
        if (!item || (item.type === 'movie' && env.taste.watchedIds.has(id))) continue;
        const scored = scoreTitle(item, { ...env, excluded: gone }, { trending: true, chart: horror });
        if (!scored || (scored.romance && base.answers.never.includes('romance'))) continue;
        out.push({ ...scored, lane: 'hindi', reasons: [horror ? (on ? `Streaming on ${on}` : 'Streaming now') : on ? `Trending on ${on}` : 'Trending now', ...(scored.onServer ? ['On your server'] : [])] });
    }
    return out;
}

function buildCuratedRows(input) {
    const { profileName = 'You', pool = [], hot = [], trendingIds = [], titlesById = new Map(), scope = 'full', typeFilter = 'all', onlyOnServer = false } = input;
    const env = prepare(input);
    const { base } = env;
    const wanted = (c) => (typeFilter === 'movie' || typeFilter === 'series' ? c.type === typeFilter : true) && (!onlyOnServer || c.onServer);
    const trendingSet = new Set(trendingIds);
    const scored = pool.map((t) => scoreTitle(t, env)).filter(Boolean)
        .filter((c) => wanted(c) && (c.votes >= (c.language === 'hi' ? 30 : c.lane === 'docs' ? 50 : 100) || c.onServer))
        .sort((a, b) => b.score - a.score);
    const trending = trendingIds.map((id) => scoreTitle(titlesById.get(id), env, { trending: true })).filter(Boolean)
        .filter((c) => wanted(c) && c.votes >= (c.language === 'hi' ? 20 : 100) && !base.wants.some((w) => w.id === c.id));
    const wantIds = new Set(base.wants.map((w) => w.id));
    const own = scored.filter((c) => !wantIds.has(c.id));
    const inHindi = hotPicks(hot, titlesById, env).filter(wanted);
    // Top Picks takes its Hindi from the same list, minus what the profile already knows
    const newHindi = inHindi.filter((c) => !env.excluded.has(c.id) && !wantIds.has(c.id) && !trendingSet.has(c.id));
    const mine = [...own.filter((c) => c.lane !== 'hindi' && (c.lane || c.person) && !trendingSet.has(c.id)), ...newHindi];

    const rows = [];
    const shown = new Set();
    const push = (id, kind, title, subtitle, items, min = MIN_ROW) => {
        if (items.length < min) return;
        for (const it of items) shown.add(it.id);
        rows.push({
            id, kind, title, subtitle, seedId: null,
            items: items.map((it) => { const out = stripInternal(it); delete out.lane; delete out.person; delete out.romance; return out; }),
        });
    };

    const everyN = base.answers.trending > 0 ? Math.round(1 / base.answers.trending) : 0;
    push('top-picks', 'top-picks', `Top Picks for ${profileName}`,
        everyN ? `Your taste first, about 1 in ${everyN} is what people are talking about` : 'From your taste profile',
        topPicks(mine, trending, env), 1);
    // the Hindi charts come straight after Top Picks, whatever the lane's weight
    if (scope === 'full' && base.lanes.hindi) {
        const where = 'on Netflix, Prime Video, JioHotstar, SonyLIV and ZEE5';
        const of = (type) => inHindi.filter((c) => c.type === type).slice(0, HOT_ROW);
        push('lane:hindi-series', 'lane', 'Trending Hindi TV', `Popular now ${where}`, of('series'), 1);
        push('lane:hindi-movies', 'lane', 'Trending Hindi movies', `Popular now ${where}`, of('movie'), 1);
        if (base.lanes.horror && !base.answers.never.includes('horror')) {
            const scary = hotPicks(hot, titlesById, env, { horror: true }).filter(wanted);
            push('lane:hindi-horror', 'lane', 'Hindi & Indian horror', `Streaming ${where}`, scary.slice(0, HOT_ROW), 1);
        }
    }
    if (scope === 'full') {
        const list = base.wants.map((w) => scoreTitle(titlesById.get(w.id), env, { wanted: true })).filter(Boolean).filter(wanted);
        push('watchlist', 'watchlist', 'On your list', 'You said you want to watch these', list, 1);

        const fresh = () => own.filter((c) => !shown.has(c.id));
        // order follows the base profile, not behaviour, so rows never change places on their own
        const lanes = LANES.filter((l) => base.lanes[l.id]).sort((a, b) => base.lanes[b.id] - base.lanes[a.id]);
        for (const lane of lanes) {
            if (lane.id === 'hindi') continue; // its chart rows sit under Top Picks
            const inLane = fresh().filter((c) => c.lane === lane.id);
            const romantic = inLane.filter((c) => c.romance).slice(1);
            const items = diversify(inLane.filter((c) => !romantic.includes(c)), { limit: PER_ROW });
            push(`lane:${lane.id}`, 'lane', lane.title, null, items);
        }
        if (base.people.length) {
            const items = diversify(fresh().filter((c) => c.person), { limit: PER_ROW, maxPerDirector: 4 });
            push('people', 'people', 'From your people', base.people.map((p) => p.name).join(', '), items);
        }
    }

    return {
        coldStart: false,
        taste: {
            topGenres: LANES.filter((l) => base.lanes[l.id]).sort((a, b) => base.lanes[b.id] - base.lanes[a.id]).map((l) => l.title),
            topThemes: [], topDirectors: base.people.map((p) => p.name), topLanguages: [],
            watchedCount: env.taste.watchedIds.size, likedCount: env.taste.likedIds.size, dismissedCount: env.taste.dismissedIds.size,
        },
        rows,
    };
}

module.exports = { buildCuratedRows, prepare, scoreTitle, MAX_LANE_SHIFT };
