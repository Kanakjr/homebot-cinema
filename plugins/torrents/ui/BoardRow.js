// Copyright (C) 2017-2026 HomeBot Cinema
// Compact "Trending This Week (By Seeds)" row on Home (slot boardRows). Hidden for kids or when cache is empty.

const React = require('react');
const { api } = require('stremio/common/serverApi');
const styles = require('./styles');

const BoardRow = () => {
    const [items, setItems] = React.useState([]);

    React.useEffect(() => {
        let alive = true;
        api('GET', '/api/torrents/trending?category=movies_popular')
            .then((res) => {
                if (!alive || !res || !Array.isArray(res.items)) return;
                const clean = res.items
                    .filter((g) => g && g.poster && !(g.releases && g.releases.length && g.releases.every((r) => r.parsed && r.parsed.isCam)))
                    .slice(0, 12);
                setItems(clean);
            })
            .catch(() => null);
        return () => { alive = false; };
    }, []);

    if (!items.length) return null;

    return (
        <section className={styles['board-row']}>
            <div className={styles['board-head']}>
                <h2 className={styles['board-title']}>Trending This Week (By Seeds)</h2>
                <a className={styles['board-more']} href="#/torrents">See all →</a>
            </div>
            <div className={styles['board-strip']}>
                {items.map((g) => (
                    <a
                        key={g.key}
                        className={styles['board-card']}
                        href={g.imdbId ? `#/detail/${g.type === 'series' ? 'series' : 'movie'}/${encodeURIComponent(g.imdbId)}` : '#/torrents'}
                        title={`${g.displayTitle || g.title} · ▲ ${g.maxSeeders} seeders`}
                    >
                        <div className={styles['board-poster-wrap']}>
                            <img className={styles['poster']} src={g.poster} alt={g.displayTitle || g.title} loading="lazy" />
                            <span className={styles['card-swarm']}>▲ {g.maxSeeders}</span>
                        </div>
                        <div className={styles['board-card-title']}>{g.displayTitle || g.title}</div>
                    </a>
                ))}
            </div>
        </section>
    );
};

module.exports = BoardRow;
