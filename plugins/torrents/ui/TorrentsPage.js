// Copyright (C) 2017-2026 HomeBot Cinema
// Main #/torrents page: weekly Popular & Trending charts with quality/language/CAM filters,
// keyboard navigation, skeleton loaders, cinematic releases modal with tiered grouping + swarm probe,
// and global multi-indexer Search & Packs.

const React = require('react');
const PropTypes = require('prop-types');
const { useNavigate } = require('react-router');
const { useCore } = require('stremio/core');
const { api, isAdmin, serverPlayerPath } = require('stremio/common/serverApi');
const { confirmDialog } = require('stremio/common/dialogs');
const ReleasesList = require('./ReleasesList');
const {
    formatUploadDate,
    groupReleasesByTier,
    extractLanguages,
    filterChartItems,
    bestResolutionOf,
    pickBestRelease,
} = require('./helpers');
const styles = require('./styles');

const DEFAULT_CATS = [
    { id: 'movies_popular', label: 'Popular Movies' },
    { id: 'movies_foreign', label: 'Foreign Movies' },
    { id: 'tv_popular', label: 'Popular TV' },
];

const formatAge = (iso) => {
    if (!iso) return 'not refreshed yet';
    const diffMin = Math.round((Date.now() - Date.parse(iso)) / 60000);
    if (diffMin < 1) return 'just now';
    if (diffMin < 60) return `${diffMin}m ago`;
    const h = Math.round(diffMin / 60);
    return `${h}h ago`;
};

const SkeletonGrid = () => (
    <div className={styles['grid']}>
        {Array.from({ length: 14 }).map((_, i) => (
            <div key={i} className={styles['skeleton-card']} aria-hidden="true">
                <div className={styles['skeleton-poster']} />
                <div className={styles['skeleton-line']} />
                <div className={styles['skeleton-line-short']} />
            </div>
        ))}
    </div>
);

const PosterCard = ({ g, focused, onOpen, cardRef }) => {
    const [imgFailed, setImgFailed] = React.useState(false);
    const showImg = !!g.poster && !imgFailed;
    const title = g.displayTitle || g.title;
    const bestRes = bestResolutionOf(g);
    const rels = g.releases || [];
    const allCam = rels.length > 0 && rels.every((r) => r && r.parsed && r.parsed.isCam);
    const ss = g.serverStatus || {};
    return (
        <div
            ref={cardRef}
            className={focused ? styles['card-focused'] : styles['card']}
            role="button"
            tabIndex={0}
            onClick={() => onOpen(g)}
            onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onOpen(g);
                }
            }}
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
                {g.hasPack ? <span className={styles['card-pack']}>PACK</span> : (allCam ? <span className={styles['card-cam']}>CAM</span> : (bestRes === '4K' ? <span className={styles['card-res']}>4K</span> : null))}
                {ss.onServer || g.onServer ? (
                    <span className={styles['card-server']}>ON SERVER</span>
                ) : (ss.downloading ? (
                    <span className={styles['card-dl']}>{ss.progress || 0}%</span>
                ) : null)}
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
PosterCard.propTypes = { g: PropTypes.object.isRequired, focused: PropTypes.bool, onOpen: PropTypes.func.isRequired, cardRef: PropTypes.func };

const TorrentsPage = () => {
    const core = useCore();
    const navigate = useNavigate();

    const [tab, setTab] = React.useState('trending');
    const [indexerCount, setIndexerCount] = React.useState(0);
    const [categories, setCategories] = React.useState(DEFAULT_CATS);
    const [category, setCategory] = React.useState('');
    const [trending, setTrending] = React.useState({ items: [], updatedAt: null, configured: true, loading: true, error: null });
    const [showUnmatched, setShowUnmatched] = React.useState(false);
    const [refreshing, setRefreshing] = React.useState(false);

    // Chart filters
    const [hideCam, setHideCam] = React.useState(false);
    const [chartRes, setChartRes] = React.useState('');
    const [packsOnly, setPacksOnly] = React.useState(false);
    const [langFilter, setLangFilter] = React.useState('');

    // Modal state
    const [selectedGroup, setSelectedGroup] = React.useState(null);
    const [extraReleases, setExtraReleases] = React.useState({ loading: false, packs: [], releases: [], error: null, loaded: false });
    const [probeState, setProbeState] = React.useState({ loading: false, health: {} });
    const [heroBusy, setHeroBusy] = React.useState(null);
    const [heroMsg, setHeroMsg] = React.useState(null);

    // Keyboard grid navigation
    const [focusIdx, setFocusIdx] = React.useState(-1);
    const cardRefs = React.useRef([]);

    // Search state
    const [query, setQuery] = React.useState('');
    const [searchCat, setSearchCat] = React.useState('all');
    const [kind, setKind] = React.useState('all');
    const [resolution, setResolution] = React.useState('');
    const [sort, setSort] = React.useState('seeders');
    const [searchHideCam, setSearchHideCam] = React.useState(false);
    const [searchState, setSearchState] = React.useState({ items: [], loading: false, error: null, ran: false });
    const [searchProbe, setSearchProbe] = React.useState({ loading: false, health: {}, note: null });

    React.useEffect(() => {
        api('GET', '/api/torrents/status')
            .then((st) => { if (st && Number.isFinite(st.enabledCount)) setIndexerCount(st.enabledCount); })
            .catch(() => null);
    }, []);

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
        setProbeState({ loading: false, health: {} });
        setHeroBusy(null);
        setHeroMsg(null);
    };

    // Close modal on Escape
    React.useEffect(() => {
        if (!selectedGroup) return undefined;
        const onKey = (e) => {
            if (e.key === 'Escape') setSelectedGroup(null);
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [selectedGroup]);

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

    const probeVisible = async (releases) => {
        const hashes = [...new Set((releases || []).map((r) => r && r.infoHash).filter((h) => typeof h === 'string' && h.length === 40))].slice(0, 12);
        if (!hashes.length) {
            setHeroMsg('No pre-resolved hashes yet — click Play/Download or search indexers first.');
            return;
        }
        setProbeState((s) => ({ ...s, loading: true }));
        try {
            const res = await api('POST', '/api/torrents/probe', { hashes });
            setProbeState({ loading: false, health: (res && res.health) || {} });
        } catch (e) {
            setProbeState((s) => ({ ...s, loading: false }));
            setHeroMsg(e.message);
        }
    };

    const playBestInGroup = async (g) => {
        const best = pickBestRelease(g.releases || []);
        if (!best) return;
        setHeroBusy('play');
        setHeroMsg(null);
        try {
            const resolved = await api('POST', '/api/torrents/resolve', {
                title: best.title,
                magnetUrl: best.magnetUrl,
                downloadUrl: best.downloadUrl,
                infoUrl: best.infoUrl,
                infoHash: best.infoHash,
            });
            const encoded = await core.transport.encodeStream({
                name: best.indexer || 'Torrent',
                description: best.title,
                infoHash: resolved.infoHash,
                sources: Array.isArray(resolved.sources) ? resolved.sources : [],
            });
            if (typeof encoded === 'string') {
                navigate(serverPlayerPath(encoded, { type: g.type, imdbId: g.imdbId || undefined }));
            }
        } catch (e) {
            setHeroMsg((e.data && e.data.message) || e.message);
        } finally {
            setHeroBusy(null);
        }
    };

    const downloadBestInGroup = async (g, force = false) => {
        const best = pickBestRelease(g.releases || []);
        if (!best) return;
        setHeroBusy('download');
        setHeroMsg(null);
        try {
            const res = await api('POST', '/api/torrents/grab', {
                title: best.title,
                indexer: best.indexer,
                size: best.size || 0,
                magnetUrl: best.magnetUrl,
                downloadUrl: best.downloadUrl,
                infoUrl: best.infoUrl,
                infoHash: best.infoHash,
                isPack: !!(best.parsed && best.parsed.isPack),
                force,
                meta: {
                    type: g.type,
                    title: g.displayTitle || g.title,
                    showTitle: g.type === 'series' ? (g.displayTitle || g.title) : null,
                    imdbId: g.imdbId,
                    tmdbId: g.tmdbId,
                    year: g.year,
                    poster: g.poster,
                },
            });
            setHeroMsg(`Added best release to staging (${res.stagingDir}).`);
        } catch (e) {
            if (e.status === 409 && e.data && e.data.error === 'insufficient_space' && !force) {
                const ok = await confirmDialog(e.data.message || 'Low disk space. Download anyway?', { title: 'Low disk space', confirmText: 'Download anyway' });
                if (ok) {
                    setHeroBusy(null);
                    return downloadBestInGroup(g, true);
                }
            } else {
                setHeroMsg((e.data && e.data.message) || e.message);
            }
        } finally {
            setHeroBusy(null);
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
        setSearchProbe({ loading: false, health: {}, note: null });
        try {
            const qs = new URLSearchParams({ q: query.trim(), category: searchCat, kind, sort, limit: '100' });
            if (resolution) qs.set('resolution', resolution);
            if (searchHideCam) qs.set('hideCam', '1');
            const data = await api('GET', `/api/torrents/search?${qs.toString()}`);
            setSearchState({ items: data.items || [], loading: false, error: null, ran: true });
        } catch (err) {
            setSearchState({ items: [], loading: false, error: err.message, ran: true });
        }
    };

    const probeSearchResults = async () => {
        const hashes = [...new Set((searchState.items || []).map((r) => r && r.infoHash).filter((h) => typeof h === 'string' && h.length === 40))].slice(0, 12);
        if (!hashes.length) {
            setSearchProbe({ loading: false, health: {}, note: 'No pre-resolved hashes in these results yet.' });
            return;
        }
        setSearchProbe((s) => ({ ...s, loading: true, note: null }));
        try {
            const res = await api('POST', '/api/torrents/probe', { hashes });
            const health = (res && res.health) || {};
            let live = 0;
            let slow = 0;
            let dead = 0;
            for (const val of Object.values(health)) {
                const v = String((val && val.verdict) || val || '').toLowerCase();
                if (v === 'good' || v === 'live') live++;
                else if (v === 'slow') slow++;
                else if (v === 'dead') dead++;
            }
            const parts = [];
            if (live) parts.push(`${live} live`);
            if (slow) parts.push(`${slow} slow`);
            if (dead) parts.push(`${dead} dead`);
            setSearchProbe({ loading: false, health, note: parts.length ? `Top ${hashes.length}: ${parts.join(' · ')}` : `Probed ${hashes.length}` });
        } catch (err) {
            setSearchProbe({ loading: false, health: {}, note: err.message });
        }
    };

    const matchedItems = trending.items.filter((g) => !!g.poster);
    const unmatchedItems = trending.items.filter((g) => !g.poster);
    const baseItems = showUnmatched || matchedItems.length === 0 ? trending.items : matchedItems;
    const languages = extractLanguages(baseItems, 6);
    const visibleItems = filterChartItems(baseItems, { hideCam, resolution: chartRes, packsOnly, language: langFilter });
    const activeCat = category || (categories[0] && categories[0].id) || 'movies_popular';

    const onGridKeyDown = (e) => {
        if (!visibleItems.length || selectedGroup) return;
        const cols = Math.max(1, Math.floor((e.currentTarget.clientWidth || 900) / 180));
        let next = focusIdx;
        if (e.key === 'ArrowRight') next = Math.min(visibleItems.length - 1, Math.max(0, focusIdx + 1));
        else if (e.key === 'ArrowLeft') next = Math.max(0, focusIdx - 1);
        else if (e.key === 'ArrowDown') next = Math.min(visibleItems.length - 1, focusIdx < 0 ? 0 : focusIdx + cols);
        else if (e.key === 'ArrowUp') next = Math.max(0, focusIdx - cols);
        else return;
        e.preventDefault();
        setFocusIdx(next);
        if (cardRefs.current[next]) cardRefs.current[next].focus();
    };

    const modalMeta = selectedGroup ? {
        type: selectedGroup.type,
        title: selectedGroup.displayTitle || selectedGroup.title,
        showTitle: selectedGroup.type === 'series' ? (selectedGroup.displayTitle || selectedGroup.title) : null,
        imdbId: selectedGroup.imdbId,
        tmdbId: selectedGroup.tmdbId,
        year: selectedGroup.year,
        poster: selectedGroup.poster,
    } : null;

    const modalTiers = selectedGroup ? groupReleasesByTier(selectedGroup.releases || []) : [];
    const latestDate = selectedGroup && selectedGroup.releases && selectedGroup.releases[0]
        ? formatUploadDate(selectedGroup.releases[0].publishDate)
        : null;
    const modalBestRes = selectedGroup ? bestResolutionOf(selectedGroup) : null;

    return (
        <div className={styles['scroll']}>
            <div className={styles['page']}>
                <div className={styles['header']}>
                    <div className={styles['header-copy']}>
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
                                        onClick={() => { setCategory(c.id); setSelectedGroup(null); setShowUnmatched(false); setLangFilter(''); setFocusIdx(-1); }}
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

                        {!trending.loading && trending.items.length > 0 ? (
                            <div className={styles['filter-bar']}>
                                <button type="button" className={hideCam ? styles['chip-active'] : styles['chip']} onClick={() => setHideCam((v) => !v)}>Hide CAM/TS</button>
                                <button type="button" className={packsOnly ? styles['chip-active'] : styles['chip']} onClick={() => setPacksOnly((v) => !v)}>Packs only</button>
                                <button type="button" className={chartRes === '4K' ? styles['chip-active'] : styles['chip']} onClick={() => setChartRes((v) => (v === '4K' ? '' : '4K'))}>4K</button>
                                <button type="button" className={chartRes === '1080p' ? styles['chip-active'] : styles['chip']} onClick={() => setChartRes((v) => (v === '1080p' ? '' : '1080p'))}>1080p</button>
                                {languages.map((lang) => (
                                    <button key={lang} type="button" className={langFilter === lang ? styles['chip-active'] : styles['chip']} onClick={() => setLangFilter((v) => (v === lang ? '' : lang))}>
                                        {lang}
                                    </button>
                                ))}
                            </div>
                        ) : null}

                        {!trending.configured ? (
                            <div className={styles['notice']}>Prowlarr is not configured yet. Set PROWLARR_URL and PROWLARR_API_KEY in environment or data/plugins.json.</div>
                        ) : null}
                        {trending.error ? <div className={styles['error']}>{trending.error}</div> : null}
                        {trending.loading ? <SkeletonGrid /> : null}
                        {!trending.loading && !trending.items.length && !trending.error ? (
                            <div className={styles['empty']}>
                                Chart cache is warming up. {isAdmin() ? 'Click Refresh to fetch this chart now.' : 'Please check back in a moment.'}
                            </div>
                        ) : null}

                        {!trending.loading && trending.items.length > 0 && visibleItems.length === 0 ? (
                            <div className={styles['empty']}>No titles match your current filters.</div>
                        ) : null}

                        {!trending.loading && visibleItems.length > 0 ? (
                            <div className={styles['grid']} onKeyDown={onGridKeyDown}>
                                {visibleItems.map((g, i) => (
                                    <PosterCard
                                        key={g.key}
                                        g={g}
                                        focused={focusIdx === i}
                                        onOpen={openGroup}
                                        cardRef={(el) => { cardRefs.current[i] = el; }}
                                    />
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
                            <div className={styles['pills']}>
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
                                <button type="button" className={searchHideCam ? styles['chip-active'] : styles['chip']} onClick={() => setSearchHideCam((v) => !v)}>Hide CAM/TS</button>
                                {!searchState.loading && searchState.ran && searchState.items.length > 0 ? (
                                    <button type="button" className={styles['btn']} disabled={searchProbe.loading} onClick={probeSearchResults}>
                                        {searchProbe.loading ? 'Probing…' : 'Probe swarm'}
                                    </button>
                                ) : null}
                            </div>
                            {searchProbe.note ? (
                                <div className={styles['bar-right']}>
                                    <span className={styles['muted']}>{searchProbe.note}</span>
                                </div>
                            ) : null}
                        </div>

                        {searchState.error ? <div className={styles['error']}>{searchState.error}</div> : null}
                        {searchState.loading ? (
                            <div className={styles['empty']}>
                                Searching {indexerCount > 0 ? `${indexerCount} Prowlarr indexers` : 'Prowlarr indexers'}…
                            </div>
                        ) : null}
                        {!searchState.loading && !searchState.ran ? (
                            <div className={styles['empty']}>Enter a title above, or leave empty and hit Search to list the latest active releases.</div>
                        ) : null}
                        {!searchState.loading && searchState.ran && !searchState.error ? (
                            <ReleasesList items={searchState.items} probeHealth={searchProbe.health} />
                        ) : null}
                    </div>
                )}

                {selectedGroup ? (
                    <div className={styles['modal-backdrop']} role="dialog" aria-modal="true" onClick={() => setSelectedGroup(null)}>
                        <div className={styles['modal']} onClick={(e) => e.stopPropagation()}>
                            <div
                                className={styles['modal-hero']}
                                style={selectedGroup.background || selectedGroup.poster
                                    ? { backgroundImage: `linear-gradient(180deg, rgba(20,20,24,0.62) 0%, #141418 100%), url("${selectedGroup.background || selectedGroup.poster}")` }
                                    : undefined}
                            >
                                <div className={styles['modal-hero-row']}>
                                    {selectedGroup.poster ? <img className={styles['modal-poster']} src={selectedGroup.poster} alt={selectedGroup.displayTitle || selectedGroup.title} /> : null}
                                    <div className={styles['modal-hero-info']}>
                                        <div className={styles['modal-head']}>
                                            <div>
                                                <h2 className={styles['modal-title']}>{selectedGroup.displayTitle || selectedGroup.title}</h2>
                                                <div className={styles['hero-meta']}>
                                                    {selectedGroup.year ? <span>{selectedGroup.year}</span> : null}
                                                    {selectedGroup.imdbRating || selectedGroup.rating ? <span className={styles['card-rating']}>★ {Number(selectedGroup.imdbRating || selectedGroup.rating).toFixed(1)}</span> : null}
                                                    {modalBestRes ? <span className={styles['badge']}>{modalBestRes}</span> : null}
                                                    {selectedGroup.hasPack ? <span className={styles['badge-pack']}>PACK</span> : null}
                                                    <span className={styles['seeds']}>▲ {selectedGroup.totalSeeders}</span>
                                                    <span className={styles['muted']}>▼ {selectedGroup.totalLeechers}</span>
                                                    {latestDate ? <span className={styles['muted']}>{latestDate}</span> : null}
                                                </div>
                                                {selectedGroup.genres && selectedGroup.genres.length ? (
                                                    <div className={styles['hero-genres']}>{selectedGroup.genres.slice(0, 4).join(' · ')}</div>
                                                ) : null}
                                            </div>
                                            <button type="button" className={styles['btn']} onClick={() => setSelectedGroup(null)}>Close</button>
                                        </div>
                                        {selectedGroup.description ? <p className={styles['hero-desc']}>{selectedGroup.description}</p> : null}
                                        <div className={styles['modal-actions']}>
                                            <button type="button" className={styles['btn-play']} disabled={!!heroBusy} onClick={() => playBestInGroup(selectedGroup)}>
                                                {heroBusy === 'play' ? 'Opening…' : '▶ Play Best'}
                                            </button>
                                            <button type="button" className={styles['btn-primary']} disabled={!!heroBusy} onClick={() => downloadBestInGroup(selectedGroup)}>
                                                {heroBusy === 'download' ? 'Adding…' : 'Download Best'}
                                            </button>
                                            <button type="button" className={styles['btn']} disabled={probeState.loading} onClick={() => probeVisible(selectedGroup.releases)}>
                                                {probeState.loading ? 'Probing…' : 'Probe swarm'}
                                            </button>
                                            {selectedGroup.imdbId ? (
                                                <a className={styles['btn']} href={`#/detail/${selectedGroup.type === 'series' ? 'series' : 'movie'}/${encodeURIComponent(selectedGroup.imdbId)}`}>
                                                    Open title
                                                </a>
                                            ) : null}
                                        </div>
                                        {heroMsg ? <div className={styles['row-ok']} style={{ marginTop: '0.5rem' }}>{heroMsg}</div> : null}
                                    </div>
                                </div>
                            </div>

                            <div className={styles['modal-body']}>
                                {modalTiers.map((tier) => (
                                    <div key={tier.id} className={styles['meta-group']}>
                                        <div className={styles['meta-heading']}>{tier.label} ({tier.items.length})</div>
                                        <ReleasesList items={tier.items} meta={modalMeta} probeHealth={probeState.health} compact />
                                    </div>
                                ))}

                                <div className={styles['modal-more']}>
                                    {!extraReleases.loaded && !extraReleases.loading ? (
                                        <button type="button" className={styles['btn-primary']} onClick={() => loadMoreFromProwlarr(selectedGroup)}>
                                            Find all releases &amp; season packs across {indexerCount > 0 ? `${indexerCount} indexers` : 'indexers'}
                                        </button>
                                    ) : null}
                                    {extraReleases.loading ? <div className={styles['muted']}>Searching {indexerCount > 0 ? `${indexerCount} Prowlarr indexers` : 'Prowlarr indexers'}…</div> : null}
                                    {extraReleases.error ? <div className={styles['error']}>{extraReleases.error}</div> : null}
                                    {extraReleases.loaded && !extraReleases.error ? (
                                        <div className={styles['meta-group']}>
                                            {extraReleases.packs.length > 0 ? (
                                                <>
                                                    <div className={styles['meta-heading']}>Season Packs &amp; Collections ({extraReleases.packs.length})</div>
                                                    <ReleasesList items={extraReleases.packs} meta={modalMeta} probeHealth={probeState.health} compact />
                                                </>
                                            ) : null}
                                            {extraReleases.releases.length > 0 ? (
                                                <>
                                                    <div className={styles['meta-heading']} style={{ marginTop: '0.8rem' }}>More Indexer Releases ({Math.min(extraReleases.releases.length, 25)})</div>
                                                    <ReleasesList items={extraReleases.releases.slice(0, 25)} meta={modalMeta} probeHealth={probeState.health} compact />
                                                </>
                                            ) : null}
                                        </div>
                                    ) : null}
                                </div>
                            </div>
                        </div>
                    </div>
                ) : null}
            </div>
        </div>
    );
};

module.exports = TorrentsPage;
