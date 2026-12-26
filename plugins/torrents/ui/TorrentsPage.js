// Copyright (C) 2017-2026 HomeBot Cinema
// Main #/torrents page: Popular/Trending charts ranked by real swarm activity + Global Search & Season Packs.

const React = require('react');
const PropTypes = require('prop-types');
const { api, isAdmin } = require('stremio/common/serverApi');
const ReleasesList = require('./ReleasesList');
const styles = require('./styles');

const DEFAULT_CATS = [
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

const PosterCard = ({ g, onOpen }) => {
    const [imgFailed, setImgFailed] = React.useState(false);
    const showImg = !!g.poster && !imgFailed;
    const title = g.displayTitle || g.title;
    return (
        <div
            className={styles['card']}
            role="button"
            tabIndex={0}
            onClick={() => onOpen(g)}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') onOpen(g); }}
        >
            <div className={styles['poster-wrap']}>
                {showImg ? (
                    <img
                        className={styles['poster']}
                        src={g.poster}
                        alt={title}
                        loading="lazy"
                        onError={() => setImgFailed(true)}
                    />
                ) : (
                    <div className={styles['poster-fallback']}>{(title || '?').slice(0, 2).toUpperCase()}</div>
                )}
                <span className={styles['card-swarm']} title="Top release seeders">▲ {g.maxSeeders}</span>
                {g.hasPack ? <span className={styles['card-pack']}>PACK</span> : null}
                {g.onServer ? <span className={styles['card-server']}>ON SERVER</span> : null}
            </div>
            <div className={styles['card-body']}>
                <div className={styles['card-title']} title={title}>{title}</div>
                <div className={styles['card-sub']}>
                    <span>{g.year || (g.type === 'series' ? 'Series' : 'Movie')}</span>
                    {g.imdbRating || g.rating ? <span className={styles['card-rating']}>★ {Number(g.imdbRating || g.rating).toFixed(1)}</span> : null}
                    <span>{g.releaseCount} rel</span>
                </div>
            </div>
        </div>
    );
};
PosterCard.propTypes = { g: PropTypes.object.isRequired, onOpen: PropTypes.func.isRequired };

const TorrentsPage = () => {
    const [tab, setTab] = React.useState('trending');
    const [categories, setCategories] = React.useState(DEFAULT_CATS);
    const [category, setCategory] = React.useState('');
    const [trending, setTrending] = React.useState({ items: [], updatedAt: null, configured: true, loading: true, error: null });
    const [showUnmatched, setShowUnmatched] = React.useState(false);
    const [refreshing, setRefreshing] = React.useState(false);
    const [selectedGroup, setSelectedGroup] = React.useState(null);
    const [extraReleases, setExtraReleases] = React.useState({ loading: false, packs: [], releases: [], error: null, loaded: false });

    const [query, setQuery] = React.useState('');
    const [searchCat, setSearchCat] = React.useState('all');
    const [kind, setKind] = React.useState('all');
    const [resolution, setResolution] = React.useState('');
    const [sort, setSort] = React.useState('seeders');
    const [searchState, setSearchState] = React.useState({ items: [], loading: false, error: null, ran: false });

    const loadTrending = React.useCallback(async (cat) => {
        setTrending((s) => ({ ...s, loading: true, error: null }));
        try {
            const qs = cat ? `?category=${encodeURIComponent(cat)}` : '';
            const data = await api('GET', `/api/torrents/trending${qs}`);
            if (Array.isArray(data.categories) && data.categories.length) {
                setCategories(data.categories);
            }
            if (!cat && data.category) setCategory(data.category);
            setTrending({
                items: data.items || [],
                updatedAt: data.updatedAt,
                configured: data.configured !== false,
                loading: false,
                error: null,
            });
        } catch (e) {
            setTrending({ items: [], updatedAt: null, configured: true, loading: false, error: e.message });
        }
    }, []);

    React.useEffect(() => {
        if (tab === 'trending') loadTrending(category);
    }, [tab, category, loadTrending]);

    const openGroup = (g) => {
        setSelectedGroup(g);
        setExtraReleases({ loading: false, packs: [], releases: [], error: null, loaded: false });
    };

    const loadMoreFromProwlarr = async (g) => {
        setExtraReleases({ loading: true, packs: [], releases: [], error: null, loaded: false });
        try {
            const qs = new URLSearchParams({ type: g.type === 'series' ? 'series' : 'movie' });
            if (g.displayTitle || g.title) qs.set('title', g.displayTitle || g.title);
            if (g.year) qs.set('year', String(g.year));
            if (g.imdbId) qs.set('imdbId', g.imdbId);
            const res = await api('GET', `/api/torrents/title?${qs.toString()}`);
            setExtraReleases({ loading: false, packs: res.packs || [], releases: res.releases || [], error: null, loaded: true });
        } catch (e) {
            setExtraReleases({ loading: false, packs: [], releases: [], error: e.message, loaded: true });
        }
    };

    const triggerRefresh = async () => {
        setRefreshing(true);
        try {
            await api('POST', '/api/torrents/trending/refresh', category ? { category } : {});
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

    const matchedItems = trending.items.filter((g) => !!g.poster);
    const unmatchedItems = trending.items.filter((g) => !g.poster);
    const visibleItems = showUnmatched || matchedItems.length === 0 ? trending.items : matchedItems;
    const activeCat = category || (categories[0] && categories[0].id) || 'movies';

    return (
        <div className={styles['scroll']}>
            <div className={styles['page']}>
                <div className={styles['header']}>
                    <div>
                        <h1 className={styles['title']}>Torrents &amp; Packs</h1>
                        <p className={styles['subtitle']}>Weekly Popular &amp; Trending charts ranked by live seeders and peers, plus multi-indexer search and full season packs.</p>
                    </div>
                    <div className={styles['mode-tabs']}>
                        <button type="button" className={tab === 'trending' ? styles['tab-active'] : styles['tab']} onClick={() => setTab('trending')}>
                            Popular &amp; Trending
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
                                {categories.map((c) => (
                                    <button
                                        key={c.id}
                                        type="button"
                                        className={activeCat === c.id ? styles['pill-active'] : styles['pill']}
                                        onClick={() => { setCategory(c.id); setSelectedGroup(null); setShowUnmatched(false); }}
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
                            <div className={styles['notice']}>Prowlarr is not configured yet. Set PROWLARR_URL and PROWLARR_API_KEY in environment or data/plugins.json.</div>
                        ) : null}
                        {trending.error ? <div className={styles['error']}>{trending.error}</div> : null}
                        {trending.loading ? <div className={styles['empty']}>Loading weekly popular titles…</div> : null}
                        {!trending.loading && !trending.items.length && !trending.error ? (
                            <div className={styles['empty']}>
                                Chart cache is warming up. {isAdmin() ? 'Click Refresh to fetch this chart now.' : 'Please check back in a moment.'}
                            </div>
                        ) : null}

                        {!trending.loading && visibleItems.length > 0 ? (
                            <div className={styles['grid']}>
                                {visibleItems.map((g) => (
                                    <PosterCard key={g.key} g={g} onOpen={openGroup} />
                                ))}
                            </div>
                        ) : null}

                        {!trending.loading && matchedItems.length > 0 && unmatchedItems.length > 0 ? (
                            <div className={styles['unmatched-toggle']}>
                                <button type="button" className={styles['btn']} onClick={() => setShowUnmatched((v) => !v)}>
                                    {showUnmatched ? 'Hide unmatched releases' : `Show ${unmatchedItems.length} unmatched releases`}
                                </button>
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
                            <div className={styles['modal-more']}>
                                {!extraReleases.loaded && !extraReleases.loading ? (
                                    <button type="button" className={styles['btn-primary']} onClick={() => loadMoreFromProwlarr(selectedGroup)}>
                                        Find all releases &amp; season packs across indexers
                                    </button>
                                ) : null}
                                {extraReleases.loading ? <div className={styles['muted']}>Searching all Prowlarr indexers…</div> : null}
                                {extraReleases.error ? <div className={styles['error']}>{extraReleases.error}</div> : null}
                                {extraReleases.loaded && !extraReleases.error ? (
                                    <div className={styles['meta-group']}>
                                        {extraReleases.packs.length > 0 ? (
                                            <>
                                                <div className={styles['meta-heading']}>Season Packs &amp; Collections</div>
                                                <ReleasesList
                                                    items={extraReleases.packs}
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
                                            </>
                                        ) : null}
                                        {extraReleases.releases.length > 0 ? (
                                            <>
                                                <div className={styles['meta-heading']} style={{ marginTop: '0.8rem' }}>More Indexer Releases</div>
                                                <ReleasesList
                                                    items={extraReleases.releases.slice(0, 20)}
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
                                            </>
                                        ) : null}
                                    </div>
                                ) : null}
                            </div>
                        </div>
                    </div>
                ) : null}
            </div>
        </div>
    );
};

module.exports = TorrentsPage;
