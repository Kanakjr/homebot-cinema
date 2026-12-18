/* global describe, it, expect */
const { heuristicScore, rankScore, sortBest } = require('../src/routes/MetaDetails/StreamsList/streamRanking');

const p = (resolution, seeders, extra = {}) => ({ resolution, seeders, sizeGB: 10, hdr: null, isCam: false, ...extra });
const row = (id, parsed) => ({ stream: { id, infoHash: id.padEnd(40, '0') }, parsed });

describe('stream ranking: local heuristic (before the server answers)', () => {
    it('puts a well-seeded 4K above a busy 1080p', () => {
        expect(heuristicScore(p('4K', 40))).toBeGreaterThan(heuristicScore(p('1080p', 3000)));
    });

    it('puts a thin or unknown-seeded 4K below a 1080p', () => {
        expect(heuristicScore(p('4K', 8))).toBeLessThan(heuristicScore(p('1080p', 20)));
        expect(heuristicScore(p('4K', null))).toBeLessThan(heuristicScore(p('1080p', null)));
    });

    it('follows the playback profile seeders threshold', () => {
        expect(heuristicScore(p('4K', 40), 100)).toBeLessThan(heuristicScore(p('1080p', 50), 100));
    });

    it('keeps CAM releases at the bottom', () => {
        expect(heuristicScore(p('1080p', 500, { isCam: true }))).toBeLessThan(heuristicScore(p('720p', 5)));
    });
});

describe('stream ranking: server scores and live swarm check', () => {
    // server scores under Best Available: 4K tier 3000+, 1080p tier 2000+
    const k4 = { accepted: true, score: 3200 };
    const hd = { accepted: true, score: 2150 };
    const rejected = { accepted: false, score: 0 };

    it('accepted releases always come before rejected ones', () => {
        expect(rankScore({ match: hd })).toBeGreaterThan(rankScore({ match: rejected, parsed: p('4K', 900) }));
    });

    it('a 4K whose probe is slow drops below a 1080p that probed good, and below an unchecked one', () => {
        expect(rankScore({ match: k4, verdict: 'slow' })).toBeLessThan(rankScore({ match: hd, verdict: 'good' }));
        expect(rankScore({ match: k4, verdict: 'slow' })).toBeLessThan(rankScore({ match: hd }));
    });

    it('a 4K that probed good stays first; a dead one sinks below every live accepted release', () => {
        expect(rankScore({ match: k4, verdict: 'good' })).toBeGreaterThan(rankScore({ match: hd, verdict: 'good' }));
        expect(rankScore({ match: k4, verdict: 'dead' })).toBeLessThan(rankScore({ match: { accepted: true, score: 1100 }, verdict: 'slow' }));
    });

    it('sortBest orders rows best first and keeps addon order for ties', () => {
        const rows = [row('a', p('1080p', 900)), row('b', p('4K', 200)), row('c', p('1080p', 900)), row('d', p('4K', 300))];
        const matches = { a: hd, b: k4, c: hd, d: k4 };
        const verdicts = { b: 'slow' };
        const out = sortBest(rows, { matchOf: (s) => matches[s.id], verdictOf: (s) => verdicts[s.id] });
        expect(out.map((r) => r.stream.id)).toEqual(['d', 'a', 'c', 'b']);
    });

    it('sortBest falls back to the heuristic while the server preview is missing', () => {
        const rows = [row('a', p('1080p', 900)), row('b', p('4K', 60)), row('c', p('4K', 3))];
        const out = sortBest(rows, { matchOf: () => null, verdictOf: () => undefined });
        expect(out.map((r) => r.stream.id)).toEqual(['b', 'a', 'c']);
    });
});
