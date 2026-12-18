// Copyright (C) 2017-2026 HomeBot Cinema
// Stream list order: releases the playback profile accepts, ranked by its server-side score and by the live swarm
// check; a quick local ranking until the server's answer arrives. Pure functions, unit-tested in tests/.

// Seeders a 4K release needs to rank above 1080p in the local ranking (the playback profile's own value wins).
const HEALTHY_SEEDERS = 25;

// One quality tier on the server is worth 1000 points. "slow" means the probe could not read 512 KB in time: such a
// release will buffer, so it drops below a healthy release one tier down. "dead" sinks to the bottom.
const HEALTH_ADJ = { good: 300, slow: -1700, dead: -5e5 };

// Rough ranking used until the profile preview arrives: 4K first when well seeded, then 1080p, then 720p.
const heuristicScore = (p, healthySeeders = HEALTHY_SEEDERS) => {
    if (!p) return 0;
    let s = 0;
    const seeders = typeof p.seeders === 'number' ? p.seeders : null;
    if (p.isCam) s -= 1000;
    if (p.resolution === '4K') s += seeders !== null && seeders >= healthySeeders ? 600 : 300;
    else if (p.resolution === '1080p') s += 500;
    else if (p.resolution === '720p') s += 200;
    if (p.hdr) s += 60;
    if (seeders !== null) s += Math.min(seeders, 300) / 3;
    if (p.sizeGB && p.sizeGB >= 1 && p.sizeGB <= 40) s += 40;
    return s;
};

/**
 * Score of one row: `match` is the server's verdict for this stream under the playback profile (or null while it
 * loads), `verdict` the swarm probe's ('good' | 'slow' | 'dead' | 'unknown' | undefined).
 */
const rankScore = ({ parsed, match, verdict, healthySeeders }) => {
    const base = match ? (match.accepted ? 1e6 : 0) + match.score : heuristicScore(parsed, healthySeeders);
    return base + (verdict ? HEALTH_ADJ[verdict] || 0 : 0);
};

/** Sorts rows ({ stream, parsed }) best first. Stable: ties keep addon order. */
const sortBest = (rows, { matchOf, verdictOf, healthySeeders }) => {
    const scored = rows.map((row) => ({
        row,
        score: rankScore({ parsed: row.parsed, match: matchOf(row.stream), verdict: verdictOf(row.stream), healthySeeders }),
    }));
    return scored.sort((a, b) => b.score - a.score).map(({ row }) => row);
};

module.exports = { HEALTHY_SEEDERS, HEALTH_ADJ, heuristicScore, rankScore, sortBest };
