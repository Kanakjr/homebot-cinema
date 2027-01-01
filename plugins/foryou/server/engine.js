'use strict';
// Local Netflix-style recommendation engine.
// Pure functions over local watch history, saved library, explicit feedback, cached title features, and server inventory.

const { kidSafe } = require('../../../server/sdk');

const DAY = 24 * 3600 * 1000;
const HALF_LIFE_DAYS = 21;
const MAX_SEED_EDGE = 0.9; // one title, however much it was liked, cannot fill the "similar to" signal by itself

let langNames = null;
function languageLabel(code) {
    if (!code) return null;
    const c = String(code).toLowerCase();
    const fallback = {
        en: 'English', hi: 'Hindi', ko: 'Korean', ja: 'Japanese', ta: 'Tamil',
        te: 'Telugu', ml: 'Malayalam', es: 'Spanish', fr: 'French', de: 'German',
        it: 'Italian', zh: 'Chinese', pt: 'Portuguese',
    };
    if (fallback[c]) return fallback[c];
    try {
        langNames = langNames || new Intl.DisplayNames(['en'], { type: 'language' });
        return langNames.of(c) || c.toUpperCase();
    } catch (_) {
        return c.toUpperCase();
    }
}

const titleCase = (s) => String(s || '')
    .replace(/\b\w/g, (m) => m.toUpperCase());

function deterministicJitter(key) {
    let h = 2166136261;
    const s = String(key || '');
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return ((h >>> 0) % 1000) / 1000;
}

function addWeight(map, key, label, delta) {
    if (!key || !delta) return;
    const cur = map.get(key) || { key, label: label || String(key), weight: 0 };
    cur.weight += delta;
    if (label && !cur.label) cur.label = label;
    map.set(key, cur);
}

function genreLabel(g, type, genreByKey) {
    if (!g) return '';
    if (typeof g === 'object') return g.name || genreByKey.get(`${type}:${g.id}`) || '';
    return genreByKey.get(`${type}:${g}`) || '';
}

/**
 * Builds the profile's multi-facet taste vector, seed anchors, watched exclusions, and neighbor graph from local state.
 */
function buildTasteProfile({ history = [], saved = [], feedbackMap = new Map(), titlesById = new Map(), genreByKey = new Map(), excludeIds = [], now = Date.now() }) {
    const genres = new Map();
    const keywords = new Map();
    const directors = new Map();
    const cast = new Map();
    const languages = new Map();
    const decades = new Map();
    const types = { movie: 0, series: 0 };
    const watchedIds = new Set(excludeIds || []);
    const dismissedIds = new Set();
    const likedIds = new Set();
    const neighbors = new Map(); // candidateImdbId -> [{ seedId, seedName, weight }]
    const seeds = [];
    const seenPositive = new Set();

    const applyTitle = (imdbId, weight, { seedName = null, isSeed = false, typeHint = 'movie' } = {}) => {
        const meta = titlesById.get(imdbId);
        if (!meta) return;
        const type = meta.type || typeHint;
        types[type] = (types[type] || 0) + weight;

        for (const g of meta.genres || []) {
            const gid = typeof g === 'object' ? g.id : g;
            const gname = genreLabel(g, type, genreByKey);
            if (gid && gname) addWeight(genres, `g:${gname.toLowerCase()}`, gname, weight);
        }
        for (const k of meta.keywords || []) {
            if (k && k.name) addWeight(keywords, `k:${k.name.toLowerCase()}`, k.name, weight * 1.15);
        }
        for (const d of meta.directors || []) {
            if (d && d.name) addWeight(directors, `d:${d.id || d.name.toLowerCase()}`, d.name, weight * 1.25);
        }
        for (const c of (meta.cast || []).slice(0, 4)) {
            if (c && c.name) addWeight(cast, `c:${c.id || c.name.toLowerCase()}`, c.name, weight * 0.7);
        }
        if (meta.language) addWeight(languages, meta.language, languageLabel(meta.language), weight * 0.6);
        if (meta.year) {
            const dec = Math.floor(meta.year / 10) * 10;
            addWeight(decades, String(dec), `${dec}s`, weight * 0.5);
        }

        if (weight > 0 && Array.isArray(meta.recs)) {
            meta.recs.forEach((cid, rank) => {
                if (!cid || cid === imdbId) return;
                const rankFactor = 1 - Math.min(0.6, rank * 0.025);
                const list = neighbors.get(cid) || [];
                list.push({ seedId: imdbId, seedName: seedName || meta.name, weight: Math.min(MAX_SEED_EDGE, weight * rankFactor) });
                neighbors.set(cid, list);
            });
        }
        if (isSeed && weight > 0.35 && !seenPositive.has(imdbId)) {
            seenPositive.add(imdbId);
            seeds.push({ id: imdbId, type, name: seedName || meta.name, weight, meta });
        }
    };

    // 1. Explicit feedback (liked / dismissed)
    for (const [imdbId, fb] of feedbackMap.entries()) {
        if (fb.signal === -1) {
            dismissedIds.add(imdbId);
            applyTitle(imdbId, -0.7, { typeHint: fb.type });
        } else if (fb.signal === 1) {
            likedIds.add(imdbId);
            const ageDays = Math.max(0, (now - fb.updatedAt) / DAY);
            const w = 2.2 * Math.max(0.4, Math.exp(-ageDays / (HALF_LIFE_DAYS * 2)));
            applyTitle(imdbId, w, { isSeed: true, typeHint: fb.type });
        }
    }

    // 2. Watch history (recency decay + completion weighting)
    for (const h of history) {
        if (!h || !h.id) continue;
        const fb = feedbackMap.get(h.id);
        if (fb && fb.signal === -1) continue;
        watchedIds.add(h.id);
        const ageDays = Math.max(0, (now - (h.lastWatched || now)) / DAY);
        const recency = Math.max(0.15, Math.exp(-ageDays / HALF_LIFE_DAYS));
        let engagement = 1.0;
        // a show with finished episodes is liked, however far into the next one the viewer is
        const done = h.finished || h.everFinished;
        if (done) engagement = 1.4;
        else if (h.progress !== null && h.progress < 0.12 && ageDays > 2) engagement = -0.35;
        const w = recency * engagement;
        applyTitle(h.id, w, { seedName: h.name, isSeed: done || engagement >= 1.0, typeHint: h.type });
    }

    // 3. Saved library (watchlist intent — does not exclude from recommendations unless watched)
    for (const s of saved) {
        if (!s || !s.id || watchedIds.has(s.id) || dismissedIds.has(s.id)) continue;
        applyTitle(s.id, 0.75, { seedName: s.name, isSeed: false, typeHint: s.type });
    }

    const topEntries = (map, n) => [...map.values()].filter((x) => x.weight > 0).sort((a, b) => b.weight - a.weight).slice(0, n);
    const maxWeight = (map) => Math.max(1, ...[...map.values()].map((v) => Math.abs(v.weight)));

    return {
        genres,
        keywords,
        directors,
        cast,
        languages,
        decades,
        types,
        maxGenre: maxWeight(genres),
        maxKeyword: maxWeight(keywords),
        maxDirector: maxWeight(directors),
        maxCast: maxWeight(cast),
        maxLang: maxWeight(languages),
        maxDecade: maxWeight(decades),
        watchedIds,
        dismissedIds,
        likedIds,
        neighbors,
        seeds: seeds.sort((a, b) => b.weight - a.weight),
        topGenres: topEntries(genres, 8),
        topThemes: topEntries(keywords, 8),
        topDirectors: topEntries(directors, 5),
        topLanguages: topEntries(languages, 4),
        topDecades: topEntries(decades, 4),
        hasSignals: seeds.length > 0 || history.length > 0 || likedIds.size > 0
            || saved.some((s) => s && titlesById.has(s.id) && !dismissedIds.has(s.id)),
    };
}

/**
 * Scores a single candidate title locally against the profile's taste vector + graph neighbors + quality prior.
 */
function scoreCandidate(item, taste, { onServerSet = new Set(), genreByKey = new Map(), isKid = false, seedSalt = 0 } = {}) {
    if (!item || !item.id || !item.poster || !item.name) return null;
    if (taste.watchedIds.has(item.id) || taste.dismissedIds.has(item.id)) return null;
    if (isKid) {
        const gids = Array.isArray(item.genreIds) ? item.genreIds : [];
        if (item.kidSafe === false || !kidSafe(item.type, gids)) return null;
    }

    const reasons = [];
    const itemGenres = (item.genres || []).map((g) => genreLabel(g, item.type, genreByKey)).filter(Boolean);

    // 1. Genre affinity
    let genreScore = 0;
    const matchedGenres = [];
    for (const gname of itemGenres) {
        const w = taste.genres.get(`g:${gname.toLowerCase()}`);
        if (w) {
            const norm = w.weight / taste.maxGenre;
            genreScore += norm;
            if (norm > 0.25) matchedGenres.push({ name: gname, norm });
        }
    }
    if (itemGenres.length) genreScore /= Math.sqrt(itemGenres.length);

    // 2. Keyword / theme affinity
    let kwScore = 0;
    const matchedThemes = [];
    for (const k of item.keywords || []) {
        const w = k && k.name ? taste.keywords.get(`k:${k.name.toLowerCase()}`) : null;
        if (w) {
            const norm = w.weight / taste.maxKeyword;
            kwScore += norm;
            if (norm > 0.2) matchedThemes.push({ name: k.name, norm });
        }
    }
    if (item.keywords && item.keywords.length) kwScore /= Math.sqrt(item.keywords.length);

    // 3. Director / Cast affinity
    let peopleScore = 0;
    let matchedPerson = null;
    for (const d of item.directors || []) {
        const w = d && d.name ? taste.directors.get(`d:${d.id || d.name.toLowerCase()}`) : null;
        if (w && w.weight > 0) {
            const norm = w.weight / taste.maxDirector;
            peopleScore += norm;
            if (!matchedPerson) matchedPerson = `Director: ${d.name}`;
        }
    }
    for (const c of item.cast || []) {
        const w = c && c.name ? taste.cast.get(`c:${c.id || c.name.toLowerCase()}`) : null;
        if (w && w.weight > 0) {
            const norm = (w.weight / taste.maxCast) * 0.65;
            peopleScore += norm;
            if (!matchedPerson) matchedPerson = `Starring ${c.name}`;
        }
    }

    // 4. Language & Decade affinity
    let contextScore = 0;
    if (item.language && taste.languages.has(item.language)) {
        contextScore += (taste.languages.get(item.language).weight / taste.maxLang) * 0.6;
    }
    if (item.year) {
        const dec = String(Math.floor(item.year / 10) * 10);
        if (taste.decades.has(dec)) contextScore += (taste.decades.get(dec).weight / taste.maxDecade) * 0.4;
    }

    // 5. Neighbor graph proximity ("Because you watched...")
    const edges = taste.neighbors.get(item.id) || [];
    let graphScore = 0;
    let topEdge = null;
    for (const e of edges) {
        graphScore += e.weight;
        if (!topEdge || e.weight > topEdge.weight) topEdge = e;
    }
    const graphNorm = Math.min(1.4, graphScore * 0.65);

    // 6. Bayesian quality prior
    const ratingNorm = Math.max(0, ((Number(item.rating) || 6.0) - 5.2) / 4.8);
    const voteConf = Math.min(1, Math.log10((Number(item.votes) || 1) + 1) / 3.2);
    const qualityScore = ratingNorm * (0.4 + 0.6 * voteConf);

    // 7. Type preference & server availability & deterministic exploration jitter
    const totalTypeW = (taste.types.movie || 0) + (taste.types.series || 0);
    const typeAffinity = totalTypeW > 0 ? ((taste.types[item.type] || 0) / totalTypeW) * 0.08 : 0;
    const onServer = onServerSet.has(item.id);
    const serverBoost = onServer ? 0.07 : 0;
    const jitter = deterministicJitter(`${seedSalt}:${item.id}`) * 0.04;

    const rawScore = taste.hasSignals
        ? (genreScore * 0.34) + (kwScore * 0.30) + (peopleScore * 0.16) + (contextScore * 0.09) + (graphNorm * 0.36) + (qualityScore * 0.24) + typeAffinity + serverBoost + jitter
        : (qualityScore * 0.65) + Math.min(0.35, Math.log10((Number(item.popularity) || 1) + 1) / 4) + serverBoost + jitter;

    if (topEdge && topEdge.seedName) reasons.push(`Similar to ${topEdge.seedName}`);
    if (matchedGenres.length) {
        const names = matchedGenres.sort((a, b) => b.norm - a.norm).slice(0, 2).map((g) => g.name);
        reasons.push(`Matches ${names.join(' & ')}`);
    }
    if (matchedThemes.length) {
        const names = matchedThemes.sort((a, b) => b.norm - a.norm).slice(0, 2).map((k) => k.name);
        reasons.push(`Themes: ${names.join(', ')}`);
    }
    if (matchedPerson) reasons.push(matchedPerson);
    if (onServer) reasons.push('On your server');
    if (reasons.length === 0 && item.rating >= 7.6 && item.votes >= 500) reasons.push(`Critically acclaimed · ★ ${item.rating.toFixed(1)}`);
    if (reasons.length === 0 && itemGenres.length) reasons.push(itemGenres.slice(0, 2).join(' · '));

    const matchPct = taste.hasSignals
        ? Math.max(62, Math.min(99, Math.round(64 + Math.tanh(Math.max(0, rawScore) * 1.15) * 35)))
        : Math.max(70, Math.min(98, Math.round(68 + qualityScore * 30)));

    return {
        id: item.id,
        tmdbId: item.tmdbId,
        type: item.type,
        name: item.name,
        year: item.year,
        poster: item.poster,
        backdrop: item.backdrop || null,
        rating: item.rating,
        votes: item.votes,
        popularity: item.popularity,
        language: item.language,
        runtimeMin: item.runtimeMin || null,
        overview: item.overview || '',
        genres: itemGenres,
        genreIds: item.genreIds || [],
        keywords: (item.keywords || []).map((k) => k.name).filter(Boolean),
        directors: item.directors || [],
        onServer,
        score: Math.round(rawScore * 1000) / 1000,
        matchPct,
        reasons: reasons.slice(0, 3),
        feedback: taste.likedIds.has(item.id) ? 1 : 0,
        _edgeSeeds: new Set(edges.map((e) => e.seedId)),
        _edgeScoreMap: new Map(edges.map((e) => [e.seedId, e.weight])),
    };
}

/**
 * Diversifies a list of scored candidates so a single director, genre pair, or globally over-shown item does not dominate.
 */
function diversify(items, { limit = 20, maxPerDirector = 2, globalSeen = null } = {}) {
    const remaining = [...items].sort((a, b) => b.score - a.score);
    const picked = [];
    const dirCount = new Map();
    const genrePairCount = new Map();

    while (remaining.length > 0 && picked.length < limit) {
        let bestIdx = 0;
        let bestAdj = -Infinity;
        const windowSize = Math.min(remaining.length, 24);
        for (let i = 0; i < windowSize; i++) {
            const c = remaining[i];
            let penalty = 0;
            for (const d of c.directors || []) {
                const cnt = dirCount.get(d.name) || 0;
                if (cnt >= maxPerDirector) penalty += 0.5;
                else if (cnt > 0) penalty += 0.14 * cnt;
            }
            const gkey = (c.genres || []).slice(0, 2).sort().join('|');
            if (gkey) penalty += (genrePairCount.get(gkey) || 0) * 0.05;
            if (globalSeen) penalty += (globalSeen.get(c.id) || 0) * 0.28;
            const adj = c.score - penalty;
            if (adj > bestAdj) {
                bestAdj = adj;
                bestIdx = i;
            }
        }
        const [chosen] = remaining.splice(bestIdx, 1);
        picked.push(chosen);
        for (const d of chosen.directors || []) dirCount.set(d.name, (dirCount.get(d.name) || 0) + 1);
        const gkey = (chosen.genres || []).slice(0, 2).sort().join('|');
        if (gkey) genrePairCount.set(gkey, (genrePairCount.get(gkey) || 0) + 1);
        if (globalSeen) globalSeen.set(chosen.id, (globalSeen.get(chosen.id) || 0) + 1);
    }
    return picked;
}

function stripInternal(item) {
    const out = { ...item };
    delete out._edgeSeeds;
    delete out._edgeScoreMap;
    delete out.directors;
    delete out.keywords;
    return out;
}

/**
 * Generates dynamic Netflix-style rows (Top Picks, Because you watched, On Your Server, thematic/genre/decade/language mixes).
 */
function buildRows({
    profileName = 'You',
    isKid = false,
    history = [],
    saved = [],
    feedbackMap = new Map(),
    pool = [],
    titlesById = new Map(),
    onServerSet = new Set(),
    genreByKey = new Map(),
    excludeIds = [],
    scope = 'full',
    typeFilter = 'all',
    onlyOnServer = false,
    seedSalt = 0,
    now = Date.now(),
}) {
    const taste = buildTasteProfile({ history, saved, feedbackMap, titlesById, genreByKey, excludeIds, now });
    const isFull = scope === 'full';
    const maxRows = isFull ? 28 : 1;
    const perRow = isFull ? 22 : 18;
    const minItems = 3;

    const scoredAll = pool
        .map((item) => scoreCandidate(item, taste, { onServerSet, genreByKey, isKid, seedSalt }))
        .filter(Boolean)
        .filter((item) => (typeFilter === 'movie' || typeFilter === 'series' ? item.type === typeFilter : true))
        .filter((item) => (onlyOnServer ? item.onServer : true))
        .sort((a, b) => b.score - a.score);

    const rows = [];
    const seenRowIds = new Set();
    const globalSeen = new Map();

    const pushRow = (id, kind, title, subtitle, list, { seedId = null, allowSmall = false } = {}) => {
        if (rows.length >= maxRows || seenRowIds.has(id)) return false;
        // before diversify: it marks what it picks as shown, which a row that is dropped must not do
        if (list.length < (allowSmall ? 1 : minItems)) return false;
        const diversified = diversify(list, { limit: perRow, globalSeen });
        seenRowIds.add(id);
        rows.push({
            id,
            kind,
            title,
            subtitle: subtitle || null,
            seedId,
            items: diversified.map(stripInternal),
        });
        return true;
    };

    // 1. Top Picks for <Profile>
    pushRow(
        'top-picks',
        'top-picks',
        isKid ? `Top Kids Picks for ${profileName}` : `Top Picks for ${profileName}`,
        taste.hasSignals ? 'Ranked locally from what you watch, save and rate' : 'Popular acclaimed titles to get started',
        scoredAll,
    );

    // 2. Because you watched / liked <Seed>
    const maxBecause = isFull ? 5 : 2;
    let becauseCount = 0;
    for (const seed of taste.seeds) {
        if (becauseCount >= maxBecause || rows.length >= maxRows) break;
        const seedGenres = new Set((seed.meta.genres || []).map((g) => genreLabel(g, seed.type, genreByKey).toLowerCase()).filter(Boolean));
        const seedKws = new Set((seed.meta.keywords || []).map((k) => k.name.toLowerCase()));
        const related = scoredAll
            .map((c) => {
                const edgeW = c._edgeScoreMap.get(seed.id) || 0;
                const sharedG = c.genres.filter((g) => seedGenres.has(g.toLowerCase())).length;
                const sharedK = c.keywords.filter((k) => seedKws.has(k.toLowerCase())).length;
                if (!edgeW && sharedG === 0 && sharedK === 0) return null;
                const typeBonus = c.type === seed.type ? 0.15 : 0;
                const localRel = (edgeW > 0 ? 1.2 : 0) + sharedG * 0.25 + sharedK * 0.35 + typeBonus + c.score * 0.2;
                const reasons = edgeW > 0 ? [`Similar to ${seed.name}`, ...c.reasons.filter((r) => !r.startsWith('Similar to '))] : [`Shares themes with ${seed.name}`, ...c.reasons];
                return { ...c, score: localRel, reasons: reasons.slice(0, 3) };
            })
            .filter(Boolean)
            .sort((a, b) => b.score - a.score);

        const verb = taste.likedIds.has(seed.id) ? 'liked' : 'watched';
        if (pushRow(`because:${seed.id}`, 'because', `Because you ${verb} ${seed.name}`, null, related, { seedId: seed.id })) {
            becauseCount++;
        }
    }

    // 3. On Your Server for You
    if (!onlyOnServer) {
        const serverList = scoredAll.filter((c) => c.onServer);
        pushRow('on-server', 'server', 'On Your Server for You', 'Ready to direct play right now', serverList, { allowSmall: false });
    }

    // 4. Dynamic Genre Mixes (from user's top genres, or safe defaults for cold start)
    const genreList = taste.topGenres.length
        ? taste.topGenres.map((g) => g.label)
        : (isKid ? ['Animation', 'Family', 'Comedy', 'Adventure'] : ['Sci-Fi & Fantasy', 'Action', 'Drama', 'Comedy', 'Thriller', 'Crime']);

    // Top genre pairs first (true Netflix micro-row feel!)
    let genrePairsAdded = 0;
    for (let i = 0; i < Math.min(3, genreList.length) && genrePairsAdded < (isFull ? 3 : 1); i++) {
        for (let j = i + 1; j < Math.min(4, genreList.length) && genrePairsAdded < (isFull ? 3 : 1); j++) {
            const gA = genreList[i];
            const gB = genreList[j];
            const matches = scoredAll.filter((c) => c.genres.includes(gA) && c.genres.includes(gB));
            if (pushRow(`pair:${gA}+${gB}`, 'genre-pair', `${gA} & ${gB}`, 'Tailored genre mix', matches)) {
                genrePairsAdded++;
            }
        }
    }

    // Single top genres
    const maxSingleGenres = isFull ? 6 : 2;
    let singleAdded = 0;
    for (const gname of genreList) {
        if (singleAdded >= maxSingleGenres) break;
        const matches = scoredAll.filter((c) => c.genres.includes(gname));
        if (pushRow(`genre:${gname}`, 'genre', `${gname} Picks for You`, null, matches)) {
            singleAdded++;
        }
    }

    // 5. Thematic / Keyword Rows (Netflix micro-categories!)
    const maxThemes = isFull ? 5 : 1;
    let themeAdded = 0;
    for (const kw of taste.topThemes) {
        if (themeAdded >= maxThemes) break;
        const target = kw.label.toLowerCase();
        const matches = scoredAll.filter((c) => c.keywords.some((k) => k.toLowerCase() === target));
        if (pushRow(`theme:${target}`, 'theme', `${titleCase(kw.label)} Stories`, 'Matched from your themes', matches)) {
            themeAdded++;
        }
    }

    // 6. Hidden Gems & Critics' Favorites
    const hiddenGems = scoredAll.filter((c) => c.rating >= 7.3 && c.votes >= 100 && c.votes <= 5000);
    pushRow('hidden-gems', 'gems', 'Hidden Gems for You', 'High-rated finds beyond the mainstream', hiddenGems);

    const critics = scoredAll.filter((c) => c.rating >= 7.8 && c.votes >= 1000);
    pushRow('critics', 'critics', 'Critics\' Favorites', 'Acclaimed titles aligned with your taste', critics);

    // 7. Full-page depth rows (Movie Night, Binge-Worthy Series, Languages, Decades, Short & Punchy, Trending)
    if (isFull) {
        if (typeFilter !== 'series') {
            pushRow('movies-for-you', 'format', 'Movie Night Picks', null, scoredAll.filter((c) => c.type === 'movie'));
            const quick = scoredAll.filter((c) => c.type === 'movie' && c.runtimeMin && c.runtimeMin <= 105);
            pushRow('short-punchy', 'mood', 'Short & Punchy', 'Under 105 minutes', quick);
        }
        if (typeFilter !== 'movie') {
            pushRow('series-for-you', 'format', 'Binge-Worthy Series', null, scoredAll.filter((c) => c.type === 'series'));
        }

        // Preferred languages (especially non-English or strong secondary language)
        for (const lang of taste.topLanguages.slice(0, 3)) {
            const label = languageLabel(lang.key);
            if (!label) continue;
            const matches = scoredAll.filter((c) => c.language === lang.key);
            pushRow(`lang:${lang.key}`, 'language', `${label} Cinema & Series`, null, matches);
        }

        // Preferred decades
        for (const dec of taste.topDecades.slice(0, 2)) {
            const d = Number(dec.key);
            if (!Number.isInteger(d)) continue;
            const matches = scoredAll.filter((c) => c.year && c.year >= d && c.year < d + 10);
            pushRow(`decade:${d}`, 'decade', `${d}s Favorites You Missed`, null, matches);
        }

        // Creators / Directors you follow
        for (const dir of taste.topDirectors.slice(0, 2)) {
            const matches = scoredAll.filter((c) => c.directors.some((d) => d.name === dir.label));
            pushRow(`dir:${dir.key}`, 'creator', `From ${dir.label}`, 'Creator spotlight', matches, { allowSmall: false });
        }

        // Recent & Trending for your taste
        const curYear = new Date(now).getUTCFullYear();
        const recent = scoredAll
            .filter((c) => c.year && c.year >= curYear - 2)
            .sort((a, b) => (b.popularity + b.score * 20) - (a.popularity + a.score * 20));
        pushRow('recent-trending', 'trending', 'New & Trending for You', `From ${curYear - 2}–${curYear}`, recent);

        // Fallback extra genres to keep #/foryou rich (20-30 rows)
        const extraGenres = isKid
            ? ['Adventure', 'Fantasy', 'Comedy', 'Sci-Fi & Fantasy', 'Mystery']
            : ['Mystery', 'Fantasy', 'Science Fiction', 'Adventure', 'Documentary', 'Animation', 'Horror', 'Romance'];
        for (const gname of extraGenres) {
            if (rows.length >= maxRows) break;
            const matches = scoredAll.filter((c) => c.genres.includes(gname));
            pushRow(`genre:${gname}`, 'genre', `Explore ${gname}`, null, matches);
        }
    }

    return {
        coldStart: !taste.hasSignals,
        taste: {
            topGenres: taste.topGenres.map((g) => g.label),
            topThemes: taste.topThemes.map((k) => titleCase(k.label)),
            topDirectors: taste.topDirectors.map((d) => d.label),
            topLanguages: taste.topLanguages.map((l) => l.label),
            watchedCount: taste.watchedIds.size,
            likedCount: taste.likedIds.size,
            dismissedCount: taste.dismissedIds.size,
        },
        rows,
    };
}

module.exports = { buildTasteProfile, scoreCandidate, diversify, buildRows, languageLabel, stripInternal, deterministicJitter };
