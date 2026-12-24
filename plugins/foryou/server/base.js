'use strict';
// The base taste profile: what a person says they love, saved per profile. It anchors For You: it decides which rows
// exist and in what order. Watches and likes only nudge it (curated.js). This file is the schema and the lane catalog.

const ID_RE = /^tt\d{1,10}$/;
const BASE_VERSION = 1;

// A lane is one row of For You and one part of a person's taste.
//   gate: a title must have one of these genres (or gateKeywords) to be in the lane at all
//   genres / keywords: what makes it a clear match; a title close to one of the lane's favourites also counts
//   discover: candidate queries for the pool
// "Trending Hindi TV / movies": the most popular Hindi titles on the subscriptions in India, refreshed daily. TMDB
// popularity, not the services' own charts. Series need a recent episode, movies a recent release.
// horror: a third row for people who also like horror. Films go further back and other Indian languages join, since
// there are few each year; TMDB has no horror genre for series, so those are found by keyword.
const HOT = {
    lang: 'hi', region: 'IN', maxEpisodes: 200, // more is a daily soap, which TMDB does not always label
    version: 2, // bump when what is fetched changes, so saved lists are fetched again
    seriesDays: 900, movieDays: 730, pages: 2, minVotes: 3, minRating: 5.5,
    providers: { 8: 'Netflix', 119: 'Prime Video', 2336: 'JioHotstar', 237: 'SonyLIV', 232: 'ZEE5' },
    horror: {
        days: 2200, minRating: 4.5,
        others: ['ml', 'ta', 'te', 'kn'], othersMinVotes: 8, othersMinRating: 6,
        seriesKeywords: [315058, 6152], // horror, supernatural
    },
    withoutGenreIds: [16, 99, 10762, 10763, 10764, 10766, 10767], // animation, documentary, kids, news, reality, soap, talk
};

const LANES = [
    {
        id: 'anime', title: 'Shonen & anime', label: 'Anime (shonen and more)',
        gate: ['Animation'], language: 'ja', genres: ['Animation'],
        discover: [
            { type: 'series', genres: ['Animation'], lang: 'ja', sort: 'popularity', minVotes: 250, minRating: 7.5 },
            { type: 'series', genres: ['Animation'], lang: 'ja', sort: 'votes', minVotes: 500 },
            { type: 'movie', genres: ['Animation'], lang: 'ja', sort: 'votes', minVotes: 1000, minRating: 7.4 },
        ],
    },
    {
        id: 'minds', title: 'Dark minds & detectives', label: 'Detectives, crime and dark minds',
        gate: ['Crime', 'Mystery', 'Thriller'], genres: ['Crime', 'Mystery'],
        keywords: ['serial killer', 'detective', 'investigation', 'psychological thriller', 'murder'],
        discover: [
            { type: 'series', genres: ['Crime', 'Mystery'], sort: 'votes', minVotes: 300, minRating: 7.5 },
            { type: 'movie', genres: ['Thriller', 'Crime'], sort: 'votes', minVotes: 2000, minRating: 7.4 },
        ],
    },
    {
        id: 'loops', title: 'Time loops & sci-fi', label: 'Time travel, loops and sci-fi',
        gate: ['Science Fiction', 'Sci-Fi & Fantasy', 'Mystery', 'Fantasy'], genres: ['Science Fiction', 'Sci-Fi & Fantasy'],
        keywords: ['time travel', 'time loop', 'parallel universe', 'dystopia', 'space'],
        discover: [
            // tag: what this query finds is a clear match for the lane (TMDB keywords: time travel, time loop)
            { type: 'movie', keywords: [4379, 10854], sort: 'votes', minVotes: 800, minRating: 6.8, tag: true },
            { type: 'series', keywords: [4379, 10854], sort: 'votes', minVotes: 150, minRating: 7, tag: true },
            { type: 'movie', genres: ['Science Fiction'], sort: 'votes', minVotes: 3000, minRating: 7.2 },
            { type: 'series', genres: ['Sci-Fi & Fantasy', 'Mystery'], sort: 'votes', minVotes: 300, minRating: 7.3 },
        ],
    },
    {
        id: 'horror', title: 'Horror & high stakes', label: 'Horror and high-stakes thrillers',
        gate: ['Horror'], gateKeywords: ['survival game', 'death game', 'survival horror'], genres: ['Horror'],
        keywords: ['survival game', 'death game'],
        discover: [
            { type: 'movie', genres: ['Horror'], sort: 'votes', minVotes: 1500, minRating: 6.8 },
            { type: 'movie', genres: ['Horror'], sort: 'popularity', minVotes: 300, minRating: 6.5 },
        ],
    },
    {
        id: 'epic', title: 'Epic worlds & superheroes', label: 'Epic fantasy and superheroes',
        gate: ['Fantasy', 'Sci-Fi & Fantasy', 'Adventure', 'Action', 'Action & Adventure'], genres: ['Fantasy'],
        keywords: ['marvel cinematic universe (mcu)', 'superhero', 'dragon', 'kingdom', 'medieval', 'sword and sorcery', 'based on comic'],
        discover: [
            { type: 'series', genres: ['Sci-Fi & Fantasy', 'Action & Adventure'], sort: 'votes', minVotes: 500, minRating: 7.5 },
            { type: 'movie', genres: ['Fantasy', 'Adventure'], sort: 'votes', minVotes: 3000, minRating: 7 },
        ],
    },
    {
        id: 'journeys', title: 'Journeys & great drama', label: 'Self-discovery journeys, true stories and classics',
        gate: ['Drama', 'Adventure', 'History', 'War', 'War & Politics', 'Western'], genres: [],
        keywords: ['road trip', 'self-discovery', 'based on true story', 'coming of age', 'survival', 'friendship'],
        acclaimed: { rating: 8, votes: 3000 },
        discover: [
            { type: 'movie', genres: ['Drama'], sort: 'votes', minVotes: 3000, minRating: 8 },
            { type: 'movie', genres: ['Adventure', 'Drama'], sort: 'votes', minVotes: 1500, minRating: 7.3 },
        ],
    },
    {
        id: 'comedy', title: 'Warm comedy', label: 'Warm, easy comedy',
        gate: ['Comedy'], genres: ['Comedy'],
        discover: [
            { type: 'movie', genres: ['Comedy'], sort: 'votes', minVotes: 2500, minRating: 7 },
            { type: 'series', genres: ['Comedy'], sort: 'votes', minVotes: 500, minRating: 7.8 },
        ],
    },
    {
        id: 'docs', title: 'True crime & nature docs', label: 'Documentaries (crime, nature)',
        gate: ['Documentary'], genres: ['Crime'],
        keywords: ['true crime', 'nature', 'wildlife', 'nature documentary', 'murder', 'serial killer'],
        discover: [
            { type: 'series', genres: ['Documentary', 'Crime'], sort: 'votes', minVotes: 50, minRating: 7, tag: true },
            { type: 'series', genres: ['Documentary'], sort: 'votes', minVotes: 150, minRating: 8, tag: true },
        ],
    },
    {
        id: 'hindi', title: 'Trending in Hindi', label: 'Hindi shows and films',
        language: 'hi', gate: null, genres: [],
        discover: [], // this row is what is streaming and popular right now: see HOT
    },
];
const LANE_IDS = LANES.map((l) => l.id);

const CHOICES = {
    scope: ['solo', 'shared'],
    evening: ['episode', 'movie', 'mix'],
    trending: [0, 0.1, 0.2, 0.33],
    pace: ['fast', 'either', 'slow'],
    hindi: ['big', 'all', 'none'],
    docs: ['both', 'series', 'films', 'none'],
    languages: ['en', 'hi', 'ja', 'ko', 'es', 'fr', 'de', 'ta', 'te', 'ml'],
    never: ['romance', 'reality', 'horror', 'gore'],
    horrorStyles: ['slow-dread', 'monster', 'slasher'],
};
const DEFAULT_ANSWERS = {
    scope: 'solo', evening: 'mix', trending: 0.2, pace: 'either', hindi: 'big', docs: 'both',
    languages: ['en'], never: [], horrorStyles: ['slow-dread', 'monster', 'slasher'], notes: '',
};

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

function cleanTitles(list, max) {
    const out = [];
    const seen = new Set();
    for (const t of Array.isArray(list) ? list : []) {
        if (!isObject(t) || !ID_RE.test(String(t.id)) || seen.has(t.id)) continue;
        seen.add(t.id);
        const entry = { id: t.id, type: t.type === 'series' ? 'series' : 'movie', name: String(t.name || '').slice(0, 120) };
        if (LANE_IDS.includes(t.lane)) entry.lane = t.lane;
        out.push(entry);
        if (out.length >= max) break;
    }
    return out;
}

/** Anything from a client or a seed file -> a well-formed base profile. Unknown values fall back to the defaults. */
function normalizeBase(input) {
    const src = isObject(input) ? input : {};
    const a = isObject(src.answers) ? src.answers : {};
    const one = (key) => (CHOICES[key].includes(a[key]) ? a[key] : DEFAULT_ANSWERS[key]);
    const many = (key) => (Array.isArray(a[key]) ? CHOICES[key].filter((v) => a[key].includes(v)) : [...DEFAULT_ANSWERS[key]]);
    const lanes = {};
    for (const id of LANE_IDS) {
        const w = Number(isObject(src.lanes) ? src.lanes[id] : 0);
        if (w > 0) lanes[id] = Math.min(1, Math.round(w * 100) / 100);
    }
    const people = [];
    for (const p of Array.isArray(src.people) ? src.people : []) {
        const name = String((p && p.name) || '').trim().slice(0, 80);
        if (name && !people.some((x) => x.name.toLowerCase() === name.toLowerCase())) people.push({ name, role: p.role === 'director' ? 'director' : 'actor' });
        if (people.length >= 12) break;
    }
    return {
        version: BASE_VERSION,
        answers: {
            scope: one('scope'), evening: one('evening'), trending: one('trending'), pace: one('pace'), hindi: one('hindi'), docs: one('docs'),
            languages: many('languages'), never: many('never'), horrorStyles: many('horrorStyles'),
            notes: String(a.notes || '').slice(0, 500),
        },
        lanes,
        anchors: cleanTitles(src.anchors, 80),
        wants: cleanTitles(src.wants, 40),
        quit: cleanTitles(src.quit, 30),
        allow: (Array.isArray(src.allow) ? src.allow : []).filter((id) => ID_RE.test(String(id))).slice(0, 20),
        people,
    };
}

module.exports = { LANES, LANE_IDS, CHOICES, DEFAULT_ANSWERS, BASE_VERSION, normalizeBase, HOT };
