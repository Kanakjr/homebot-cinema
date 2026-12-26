// Copyright (C) 2017-2026 HomeBot Cinema
// Main #/torrents page: Popular/Trending ranked by swarm activity + Global Search & Season Packs.

const React = require('react');
const { api, isAdmin } = require('stremio/common/serverApi');
const ReleasesList = require('./ReleasesList');
const styles = require('./styles');

const TREND_CATS = [
    { id: 'movies', label: 'Popular Movies' },
    { id: 'foreign', label: 'Foreign & Regional' },
    { id: 'tv', label: 'Popular TV' },
];

const formatAge = (iso) => {
    if (!iso) return 'not refreshed yet';
    const diffMin = Math.round((Date.now() - Date.parse(iso)) / 60000);
    if (diffMin < 1) return 'just now';
    if (diffMin < 60) return `${diffMin}m ago`;
    const h = Math.round(diffMin / 60);
    return `${h}h ago`;
};

const TorrentsPage = () => {
    const [tab, setTab] = React.useState('trending'); // 'trending' | 'search'
    const [category, setCategory] = React.useState('movies');
    const [trending, setTrending] = React.useState({ items: [], updatedAt: null, configured: true, loading: true, error: null });
    const [refreshing, setRefreshing] = React.useState(false);
    const [selectedGroup, setSelectedGroup] = React.useState(null);

    const [query, setQuery] = React.useState('');
    const [searchCat, setSearchCat] = React.useState('all');
    const [kind, setKind] = React.useState('all');
    const [resolution, setResolution] = React.useState('');
    const [sort, setSort] = React.useState('seeders');
    const [searchState, setSearchState] = React.useState({ items: [], loading: false, error: null, ran: false });

    const loadTrending = React.useCallback(async (cat) => {
        setTrending((s) => ({ ...s, loading: true, error: null }));
        try {
            const data = await api('GET', `/api/torrents/trending?category=${encodeURIComponent(cat)}`);
            setTrending({ items: data.items || [], updatedAt: data.updatedAt, configured: data.configured !== false, loading: false, error: null });
        } catch (e) {
            setTrending({ items: [], updatedAt: null, configured: true, loading: false, error: e.message });
        }
    }, []);

    React.useEffect(() => {
        if (tab === 'trending') loadTrending(category);
    }, [tab, category, loadTrending]);

    const triggerRefresh = async () => {
        setRefreshing(true);
        try {
            await api('POST', '/api/torrents/trending/refresh', { category });
            await loadTrending(category);
        } catch (e) {
            setTrending((s) => ({ ...s, error: e.message }));
        } finally {
            setRefreshing(false);
        }
    };

    const runSearch = async (e) => {
        if (e) e.preventDefault();
        setSearchState((s) => ({ ...s, loading: true, error: null, ran: true }));
        try {
            const qs = new URLSearchParams({ q: query.trim(), category: searchCat, kind, sort, limit: '100' });
            if (resolution) qs.set('resolution', resolution);
            const data = await api('GET', `/api/torrents/search?${qs.toString()}`);
            setSearchState({ items: data.items || [], loading: false, error: null, ran: true });
        } catch (err) {
            setSearchState({ items: [], loading: false, error: err.message, ran: true });
        }
    };

    return (
        <div className={styles['scroll']}>
            <div className={styles['page']}>
                <div className={styles['header']}>
                    <div>
                        <h1 className={styles['title']}>Torrents &amp; Packs</h1>
                        <p className={styles['subtitle']}>Discover what is actually trending by live seeders and peers, or search full season packs across all indexers.</p>
                    </div>
                    <div className={styles['mode-tabs']}>
                        <button type="button" className={tab === 'trending' ? styles['tab-active'] : styles['tab']} onClick={() => setTab('trending')}>
                            Popular by Swarm
                        </button>
                        <button type="button" className={tab === 'search' ? styles['tab-active'] : styles['tab']} onClick={() => setTab('search')}>
                            Search &amp; Packs
                        </button>
                    </div>
                </div>

                {tab === 'trending' ? (
                    <div>
                        <div className={styles['bar']}>
                            <div className={styles['pills']}>
                                {TREND_CATS.map((c) => (
                                    <button
                                        key={c.id}
                                        type="button"
                                        className={category === c.id ? styles['pill-active'] : styles['pill']}
                                        onClick={() => { setCategory(c.id); setSelectedGroup(null); }}
                                    >
                                        {c.label}
                                    </button>
                                ))}
                            </div>
                            <div className={styles['bar-right']}>
                                <span className={styles['muted']}>Updated {formatAge(trending.updatedAt)}</span>
                                {isAdmin() ? (
                                    <button type="button" className={styles['btn']} disabled={refreshing} onClick={triggerRefresh}>
                                        {refreshing ? 'Refreshing…' : 'Refresh'}
                                    </button>
                                ) : null}
                            </div>
                        </div>

                        {!trending.configured ? (
                            <div className={styles['notice']}>Prowlarr is not configured yet. Set PROWLARR_URL and PROWLARR_API_KEY in Admin &gt; Torrents or environment config.</div>
                        ) : null}
                        {trending.error ? <div className={styles['error']}>{trending.error}</div> : null}
                        {trending.loading ? <div className={styles['empty']}>Loading swarm-ranked titles…</div> : null}
                        {!trending.loading && !trending.items.length && !trending.error ? (
                            <div className={styles['empty']}>
                                No cached releases yet. {isAdmin() ? 'Click Refresh to pull the latest popular feeds from Prowlarr.' : 'Ask an admin to refresh the feeds.'}
                            </div>
                        ) : null}

                        {!trending.loading && trending.items.length > 0 ? (
                            <div className={styles['grid']}>
                                {trending.items.map((g) => (
                                    <div key={g.key} className={styles['card']} role="button" tabIndex={0} onClick={() => setSelectedGroup(g)} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') setSelectedGroup(g); }}>
                                        <div className={styles['poster-wrap']}>
                                            {g.poster ? (
                                                <img className={styles['poster']} src={g.poster} alt={g.displayTitle || g.title} loading="lazy" />
                                            ) : (
                                                <div className={styles['poster-fallback']}>{(g.displayTitle || g.title || '?').slice(0, 2).toUpperCase()}</div>
                                            )}
                                            <span className={styles['card-swarm']} title="Top release seeders / total leechers">
                                                ▲ {g.maxSeeders}
                                            </span>
                                            {g.hasPack ? <span className={styles['card-pack']}>PACK</span> : null}
                                            {g.onServer ? <span className={styles['card-server']}>ON SERVER</span> : null}
                                        </div>
                                        <div className={styles['card-body']}>
                                            <div className={styles['card-title']} title={g.displayTitle || g.title}>{g.displayTitle || g.title}</div>
                                            <div className={styles['card-sub']}>
                                                <span>{g.year || (g.type === 'series' ? 'Series' : 'Movie')}</span>
                                                {g.imdbRating || g.rating ? <span className={styles['card-rating']}>★ {Number(g.imdbRating || g.rating).toFixed(1)}</span> : null}
                                                <span>{g.releaseCount} rel</span>
                                            </div>
                                        </div>
                                    </div>
                                ))}
                            </div>
                        ) : null}
                    </div>
                ) : (
                    <div>
                        <form className={styles['search-form']} onSubmit={runSearch}>
                            <input
                                type="search"
                                className={styles['search-input']}
                                value={query}
                                onChange={(e) => setQuery(e.target.value)}
                                placeholder="Search movie, show, or season pack (e.g. Severance S01, Dune 2024)…"
                            />
                            <button type="submit" className={styles['btn-primary']} disabled={searchState.loading}>
                                {searchState.loading ? 'Searching…' : 'Search'}
                            </button>
                        </form>
                        <div className={styles['bar']}>
                            <select className={styles['select']} value={searchCat} onChange={(e) => setSearchCat(e.target.value)}>
                                <option value="all">All categories</option>
                                <option value="movies">Movies</option>
                                <option value="tv">TV Shows</option>
                                <option value="foreign">Foreign &amp; Regional</option>
                            </select>
                            <select className={styles['select']} value={kind} onChange={(e) => setKind(e.target.value)}>
                                <option value="all">All types</option>
                                <option value="pack">Season packs &amp; collections</option>
                                <option value="movie">Single movies</option>
                                <option value="episode">Single episodes</option>
                            </select>
                            <select className={styles['select']} value={resolution} onChange={(e) => setResolution(e.target.value)}>
                                <option value="">Any quality</option>
                                <option value="4K">4K / 2160p</option>
                                <option value="1080p">1080p</option>
                                <option value="720p">720p</option>
                            </select>
                            <select className={styles['select']} value={sort} onChange={(e) => setSort(e.target.value)}>
                                <option value="seeders">Sort: Most seeders</option>
                                <option value="score">Sort: Best quality + pack</option>
                                <option value="newest">Sort: Newest</option>
                                <option value="size">Sort: Largest</option>
                            </select>
                        </div>

                        {searchState.error ? <div className={styles['error']}>{searchState.error}</div> : null}
                        {searchState.loading ? <div className={styles['empty']}>Querying Prowlarr indexers…</div> : null}
                        {!searchState.loading && !searchState.ran ? (
                            <div className={styles['empty']}>Enter a title above, or leave empty and hit Search to list the latest active releases.</div>
                        ) : null}
                        {!searchState.loading && searchState.ran && !searchState.error ? (
                            <ReleasesList items={searchState.items} />
                        ) : null}
                    </div>
                )}

                {selectedGroup ? (
                    <div className={styles['modal-backdrop']} role="dialog" aria-modal="true" onClick={() => setSelectedGroup(null)}>
                        <div className={styles['modal']} onClick={(e) => e.stopPropagation()}>
                            <div className={styles['modal-head']}>
                                <div>
                                    <h2 className={styles['modal-title']}>{selectedGroup.displayTitle || selectedGroup.title}</h2>
                                    <div className={styles['muted']}>
                                        {selectedGroup.year ? `${selectedGroup.year} · ` : ''}
                                        ▲ {selectedGroup.totalSeeders} total seeders · ▼ {selectedGroup.totalLeechers} peers · {selectedGroup.releaseCount} releases
                                    </div>
                                </div>
                                <div className={styles['modal-actions']}>
                                    {selectedGroup.imdbId ? (
                                        <a className={styles['btn']} href={`#/detail/${selectedGroup.type === 'series' ? 'series' : 'movie'}/${encodeURIComponent(selectedGroup.imdbId)}`}>
                                            Open title
                                        </a>
                                    ) : null}
                                    <button type="button" className={styles['btn']} onClick={() => setSelectedGroup(null)}>Close</button>
                                </div>
                            </div>
                            <ReleasesList
                                items={selectedGroup.releases || []}
                                meta={{
                                    type: selectedGroup.type,
                                    title: selectedGroup.displayTitle || selectedGroup.title,
                                    showTitle: selectedGroup.type === 'series' ? (selectedGroup.displayTitle || selectedGroup.title) : null,
                                    imdbId: selectedGroup.imdbId,
                                    tmdbId: selectedGroup.tmdbId,
                                    year: selectedGroup.year,
                                    poster: selectedGroup.poster,
                                }}
                                compact
                            />
                        </div>
                    </div>
                ) : null}
            </div>
        </div>
    );
};

module.exports = TorrentsPage;
