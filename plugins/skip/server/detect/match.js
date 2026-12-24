'use strict';
// Intro detection, step 2: find the stretch of audio two episodes share, and agree on it across a season.
// Times are seconds from the start of the file.

const { HOP_SECONDS, FRAME, RATE } = require('./fingerprint');

// 10 s: many title sequences are only about 12 s long. SKIP_DETECT_MIN_SECONDS raises it.
const MIN_SECONDS = 10;
const MAX_SECONDS = 120;
const SAME_CONTENT_SECONDS = 300; // a shared stretch this long means two copies of one episode: they prove nothing
const MAX_BIT_ERROR = 0.32; // unrelated audio averages 0.5, the same audio re-encoded about 0.1
const WINDOW = 24; // frames (~3 s) the bit error is averaged over
const GAP = 16; // frames (~2 s): a dip this short inside a match does not split it
const MIN_HITS = 4; // identical words needed before an offset is examined
const OFFSETS = 8; // best offsets examined per pair
const AGREE_SECONDS = 4; // how close two episodes' answers must be to count as the same segment
const MIN_SUPPORT = 2; // other episodes that must agree

function popcount(v) {
    v -= (v >>> 1) & 0x55555555;
    v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
    return Math.imul((v + (v >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
}

/** Offsets (frames, b - a) at which many words of a appear in b, allowing one wrong bit. */
function candidateOffsets(a, b) {
    const index = new Map();
    for (let j = 0; j < b.hashes.length; j++) {
        if (!b.voiced[j]) continue;
        const list = index.get(b.hashes[j]);
        if (!list) index.set(b.hashes[j], [j]);
        else if (list.length < 20) list.push(j);
    }
    const votes = new Map();
    for (let i = 0; i < a.hashes.length; i++) {
        if (!a.voiced[i]) continue;
        for (let bit = -1; bit < 32; bit++) {
            const word = bit < 0 ? a.hashes[i] : (a.hashes[i] ^ (1 << bit)) >>> 0;
            const list = index.get(word);
            if (list) for (const j of list) votes.set(j - i, (votes.get(j - i) || 0) + 1);
        }
    }
    const out = [];
    for (const [offset, n] of [...votes].sort((x, y) => y[1] - x[1])) {
        if (n < MIN_HITS || out.length >= OFFSETS) break;
        if (!out.some((o) => Math.abs(o - offset) <= 2)) out.push(offset);
    }
    return out;
}

/** Runs of low bit error along one offset -> [{ from, to, error }] in frames of a (to is exclusive). */
function runsAt(a, b, offset) {
    const first = Math.max(0, -offset);
    const last = Math.min(a.hashes.length, b.hashes.length - offset);
    const n = last - first;
    if (n < WINDOW) return [];
    const sum = new Float64Array(n + 1);
    for (let k = 0; k < n; k++) {
        const i = first + k;
        const bits = a.voiced[i] && b.voiced[i + offset] ? popcount((a.hashes[i] ^ b.hashes[i + offset]) >>> 0) : 16;
        sum[k + 1] = sum[k] + bits / 32;
    }
    const half = WINDOW / 2;
    const runs = [];
    for (let k = 0; k < n; k++) {
        const lo = Math.max(0, k - half);
        const hi = Math.min(n, k + half);
        if ((sum[hi] - sum[lo]) / (hi - lo) > MAX_BIT_ERROR) continue;
        const prev = runs[runs.length - 1];
        if (prev && k - prev.to <= GAP) prev.to = k + 1;
        else runs.push({ from: k, to: k + 1 });
    }
    return runs.map((r) => ({
        from: first + r.from,
        to: first + r.to,
        error: (sum[r.to] - sum[r.from]) / (r.to - r.from),
    }));
}

const at = (frame) => Math.round((frame * HOP_SECONDS + FRAME / RATE / 2) * 1000) / 1000;

/** Shared segments of two fingerprints -> [{ a: { start, end }, b: { start, end }, error }], longest first. */
function matchPair(a, b, { minSeconds = MIN_SECONDS } = {}) {
    const found = [];
    for (const offset of candidateOffsets(a, b)) {
        for (const r of runsAt(a, b, offset)) {
            const seconds = (r.to - r.from) * HOP_SECONDS;
            if (seconds > SAME_CONTENT_SECONDS) return [];
            // longer than MAX is a repeated block, not an intro
            if (seconds < minSeconds || seconds > MAX_SECONDS) continue;
            found.push({
                a: { start: at(r.from), end: at(r.to) },
                b: { start: at(r.from + offset), end: at(r.to + offset) },
                error: r.error,
            });
        }
    }
    return found.sort((x, y) => (y.a.end - y.a.start) - (x.a.end - x.a.start));
}

const median = (list) => {
    const s = [...list].sort((x, y) => x - y);
    const mid = Math.floor(s.length / 2);
    return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

/**
 * One episode's answer from what it shares with others. candidates: [{ episode, start, end, error }] (episode = the OTHER one).
 * compared: how many other episodes it was checked against. -> { start, end, confidence, support } or null.
 */
function agree(candidates, compared, { minSeconds = MIN_SECONDS } = {}) {
    let best = null;
    for (const seed of candidates) {
        const votes = new Map(); // one vote per other episode: its closest answer
        for (const c of candidates) {
            const off = Math.abs(c.start - seed.start) + Math.abs(c.end - seed.end);
            if (Math.abs(c.start - seed.start) > AGREE_SECONDS || Math.abs(c.end - seed.end) > AGREE_SECONDS) continue;
            const prev = votes.get(c.episode);
            if (!prev || off < prev.off) votes.set(c.episode, { c, off });
        }
        if (votes.size < MIN_SUPPORT) continue;
        const list = [...votes.values()].map((v) => v.c);
        const start = median(list.map((c) => c.start));
        const end = median(list.map((c) => c.end));
        const length = end - start;
        if (length < minSeconds || length > MAX_SECONDS) continue;
        if (!best || list.length > best.support || (list.length === best.support && length > best.end - best.start)) {
            const error = list.reduce((s, c) => s + c.error, 0) / list.length;
            const confidence = Math.min(1, list.length / Math.max(MIN_SUPPORT, compared)) * (1 - error);
            best = { start, end, support: list.length, confidence: Math.round(confidence * 100) / 100 };
        }
    }
    return best;
}

/**
 * The episodes to compare `episode` with: the nearest ones by number, at most `count`.
 * episodes: distinct episode numbers of the season.
 */
function neighbours(episode, episodes, count = 6) {
    return episodes
        .filter((e) => e !== episode)
        .sort((x, y) => Math.abs(x - episode) - Math.abs(y - episode) || x - y)
        .slice(0, count);
}

/**
 * files: [{ id, episode, print }] of one season (an episode may have several files; they never vote for each other, and the
 * others are compared with its first one). -> Map<id, { start, end, confidence, support } | null>
 */
async function detectSeason(files, { count = 6, minSeconds = MIN_SECONDS, pause = () => undefined } = {}) {
    const first = new Map();
    for (const f of files) if (!first.has(f.episode)) first.set(f.episode, f);
    const episodes = [...first.keys()];
    const out = new Map();
    for (const file of files) {
        const others = neighbours(file.episode, episodes, count);
        const candidates = [];
        for (const episode of others) {
            for (const m of matchPair(file.print, first.get(episode).print, { minSeconds })) {
                candidates.push({ episode, ...m.a, error: m.error });
            }
            await pause();
        }
        out.set(file.id, agree(candidates, others.length, { minSeconds }));
    }
    return out;
}

module.exports = { matchPair, agree, neighbours, detectSeason, popcount, MIN_SECONDS, MAX_SECONDS, MIN_SUPPORT };
