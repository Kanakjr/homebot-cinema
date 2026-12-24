'use strict';
// IMDb ratings for title cards. Lists come from TMDB with TMDB's score, but the title page shows IMDb's (from
// Cinemeta), so cards take the IMDb one from the same place. Saved in SQLite; a page waits only briefly for the
// ones not saved yet, the rest are fetched behind it. A title without an IMDb score keeps the one it came with.

const CINEMETA = 'https://v3-cinemeta.strem.io';
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const RETRY_NONE_MS = 24 * 60 * 60 * 1000; // a new release often gets its score within days

function createImdbRatings({ raw, now = Date.now, fetchJson, concurrency = 8, waitMs = 2500 }) {
    const getJson = fetchJson || (async (url) => {
        const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
        if (res.status === 404) return null;
        if (!res.ok) throw new Error(`cinemeta_http_${res.status}`);
        return res.json();
    });
    const select = raw.prepare('SELECT rating, fetched_at FROM imdb_ratings WHERE imdb_id = ?');
    const upsert = raw.prepare('INSERT OR REPLACE INTO imdb_ratings (imdb_id, rating, fetched_at) VALUES (?, ?, ?)');
    const inflight = new Map(); // imdb id -> promise
    const queue = [];
    let running = 0;

    function pump() {
        while (running < concurrency && queue.length) {
            running += 1;
            queue.shift()().finally(() => { running -= 1; pump(); });
        }
    }

    function lookup(id, type) {
        if (!inflight.has(id)) {
            inflight.set(id, new Promise((resolve) => {
                queue.push(async () => {
                    try {
                        const body = await getJson(`${CINEMETA}/meta/${type}/${id}.json`);
                        const rating = Number(body && body.meta && body.meta.imdbRating);
                        upsert.run(id, rating > 0 ? rating : null, now());
                    } catch (_) { /* unreachable: nothing saved, so it is asked again next time */ }
                    inflight.delete(id);
                    resolve();
                });
                pump();
            }));
        }
        return inflight.get(id);
    }

    /** Copies of `items` ({ id, type, rating }) with `rating` set to IMDb's where it is known. */
    async function apply(items, { wait = waitMs } = {}) {
        const missing = [];
        for (const it of items) {
            if (!it || !/^tt\d+$/.test(it.id)) continue;
            const row = select.get(it.id);
            const age = row ? now() - row.fetched_at : 0;
            if (row && age < (row.rating ? KEEP_MS : RETRY_NONE_MS)) continue;
            const pending = lookup(it.id, it.type === 'series' ? 'series' : 'movie');
            if (!row) missing.push(pending); // an old value is shown while it refreshes
        }
        if (missing.length && wait > 0) {
            let timer;
            await Promise.race([Promise.all(missing), new Promise((resolve) => { timer = setTimeout(resolve, wait); })]);
            clearTimeout(timer);
        }
        return items.map((it) => {
            const row = it && select.get(it.id);
            return row && row.rating ? { ...it, rating: row.rating, ratingSource: 'imdb' } : it;
        });
    }

    return { apply };
}

module.exports = { createImdbRatings };
