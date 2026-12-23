// Copyright (C) 2017-2026 HomeBot Cinema
// Dedicated #/foryou page showing 20-30 personalized Netflix-style rows, taste DNA, filters, and feedback manager.

const React = require('react');
const classnames = require('classnames');
const { MainNavBars } = require('stremio/components');
const PageHeader = require('stremio/components/PageHeader');
const { api } = require('stremio/common/serverApi');
const RecoRow = require('./RecoRow');
const TasteProfile = require('./TasteProfile');
const state = require('./state');
const styles = require('./styles');

const ForYouPage = () => {
    const [data, setData] = React.useState(null);
    const [loading, setLoading] = React.useState(true);
    const [error, setError] = React.useState('');
    const [type, setType] = React.useState('all');
    const [onServer, setOnServer] = React.useState(false);
    const [refreshing, setRefreshing] = React.useState(false);
    const [fbOpen, setFbOpen] = React.useState(false);
    const [profileOpen, setProfileOpen] = React.useState(false);
    const closeProfile = React.useCallback(() => setProfileOpen(false), []);
    const [fbData, setFbData] = React.useState({ liked: [], dismissed: [] });

    const load = React.useCallback((force = false) => {
        let alive = true;
        setError('');
        state.fetchRows({ scope: 'full', type, onServer, force })
            .then((res) => { if (alive) setData(res); })
            .catch((e) => { if (alive) setError(e.message || 'Could not load recommendations'); })
            .finally(() => { if (alive) { setLoading(false); setRefreshing(false); } });
        return () => { alive = false; };
    }, [type, onServer]);

    React.useEffect(() => {
        setLoading(true);
        return load(false);
    }, [load]);

    React.useEffect(() => state.follow(setData, () => load(true)), [load]);

    // the server is still indexing a new taste profile: ask again shortly
    React.useEffect(() => {
        if (!data || !data.building) return undefined;
        const timer = setTimeout(() => load(true), 5000);
        return () => clearTimeout(timer);
    }, [data, load]);

    const loadFeedbackList = React.useCallback(() => {
        api('GET', '/api/foryou/feedback').then(setFbData).catch(() => null);
    }, []);

    React.useEffect(() => {
        if (fbOpen) loadFeedbackList();
    }, [fbOpen, loadFeedbackList]);

    React.useEffect(() => {
        if (!fbOpen) return undefined;
        const onKey = (e) => {
            if (e.key === 'Escape') {
                e.stopPropagation();
                setFbOpen(false);
            }
        };
        window.addEventListener('keydown', onKey, true);
        return () => window.removeEventListener('keydown', onKey, true);
    }, [fbOpen]);

    const onFeedback = React.useCallback(async (item, signal) => {
        setData((prev) => (prev ? { ...prev, rows: state.applyOptimisticFeedback(prev.rows, item.id, signal) } : prev));
        try {
            await state.sendFeedback({ imdbId: item.id, type: item.type, signal });
        } catch (_) {
            load(true);
        }
    }, [load]);

    const onRefresh = async () => {
        if (refreshing) return;
        setRefreshing(true);
        try {
            await state.refreshRecommendations();
        } catch (_) {
            setRefreshing(false);
        }
    };

    const undoFeedback = async (entry) => {
        await state.sendFeedback({ imdbId: entry.id, type: entry.type, signal: 0 });
        loadFeedbackList();
    };

    const profileName = data?.profile?.name || 'You';
    const isKid = !!data?.profile?.isKid;
    const taste = data?.taste;
    const hasBase = !!data?.hasBase;
    // with a base profile each chip is one of the rows below
    const laneRows = hasBase ? (data.rows || []).filter((r) => r.kind === 'lane') : [];
    const jumpTo = (id) => document.getElementById(`foryou-row-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    const feedbackCount = (taste?.likedCount || 0) + (taste?.dismissedCount || 0);

    return (
        <div className={styles['page']}>
            <PageHeader
                eyebrow={isKid ? 'FOR YOU · KIDS MODE' : 'FOR YOU · LOCAL ENGINE'}
                title={isKid ? `Kids Picks for ${profileName}` : `Picked for ${profileName}`}
                subtitle={hasBase ? 'Anchored on your taste profile. Likes and watches adjust it slowly.' : taste && taste.watchedCount > 0
                    ? `Built locally from ${taste.watchedCount} watched ${taste.watchedCount === 1 ? 'title' : 'titles'}${taste.likedCount ? ` and ${taste.likedCount} ${taste.likedCount === 1 ? 'like' : 'likes'}` : ''}`
                    : 'Watch or like titles to personalize every row on this page'}
                actions={(
                    <div className={styles['board-actions']}>
                        {data && !isKid ? (
                            <button type="button" className={styles['pill-btn']} onClick={() => setProfileOpen(true)}>
                                {hasBase ? 'Taste profile' : 'Set up taste profile'}
                            </button>
                        ) : null}
                        <button type="button" className={styles['pill-btn']} onClick={() => setFbOpen(true)}>
                            Feedback{feedbackCount ? ` (${feedbackCount})` : ''}
                        </button>
                        <button type="button" className={styles['pill-btn']} onClick={onRefresh} disabled={refreshing}>
                            {refreshing ? 'Refreshing…' : 'Refresh picks'}
                        </button>
                    </div>
                )}
            />

            {hasBase ? (laneRows.length ? (
                <div className={styles['taste-bar']} aria-label="Jump to a row">
                    {laneRows.map((r) => <button key={r.id} type="button" className={styles['taste-chip']} onClick={() => jumpTo(r.id)}>{r.title}</button>)}
                </div>
            ) : null) : taste && (taste.topGenres.length > 0 || taste.topThemes.length > 0) ? (
                <div className={styles['taste-bar']} aria-label="Your taste profile">
                    {taste.topGenres.slice(0, 5).map((g) => <span key={g} className={styles['taste-chip']}>{g}</span>)}
                    {taste.topThemes.slice(0, 4).map((k) => <span key={k} className={styles['taste-chip']}>#{k}</span>)}
                    {taste.topLanguages.slice(0, 2).map((l) => <span key={l} className={styles['taste-chip']}>{l}</span>)}
                </div>
            ) : null}

            <div className={styles['filter-bar']}>
                {[['all', 'All'], ['movie', 'Movies'], ['series', 'Series']].map(([val, label]) => (
                    <button
                        key={val}
                        type="button"
                        className={classnames(styles['pill-btn'], { [styles['active']]: type === val })}
                        onClick={() => setType(val)}
                    >
                        {label}
                    </button>
                ))}
                <button
                    type="button"
                    className={classnames(styles['pill-btn'], { [styles['active']]: onServer })}
                    onClick={() => setOnServer((v) => !v)}
                >
                    On server only
                </button>
            </div>

            {data && !hasBase && !isKid ? (
                <div className={styles['cold-notice']}>Answer a few questions to give For You a steady base, so a like or two cannot swing it.</div>
            ) : null}
            {data?.building ? <div className={styles['cold-notice']} role="status">Indexing your favourites. Rows fill in over the next minute or so.</div> : null}

            {error ? <div className={styles['cold-notice']}>{error}</div> : null}

            {loading && !data ? (
                <div>
                    {[0, 1, 2].map((r) => (
                        <div key={r} className={styles['row-block']}>
                            <div className={styles['skeleton-rail']}>
                                {[0, 1, 2, 3, 4, 5, 6].map((c) => <div key={c} className={styles['skeleton-card']} />)}
                            </div>
                        </div>
                    ))}
                </div>
            ) : null}

            {!loading && data && data.rows.length === 0 ? (
                <div className={styles['cold-notice']}>
                    No matching recommendations for these filters yet. Try clearing &ldquo;On server only&rdquo; or switching back to All.
                </div>
            ) : null}

            {data && data.rows ? data.rows.map((row) => (
                <RecoRow key={row.id} row={row} onFeedback={onFeedback} />
            )) : null}

            {profileOpen ? <TasteProfile onClose={closeProfile} /> : null}

            {fbOpen ? (
                <div className={styles['modal-scrim']} onMouseDown={() => setFbOpen(false)}>
                    <div className={styles['modal-panel']} role="dialog" aria-label="Manage recommendation feedback" onMouseDown={(e) => e.stopPropagation()}>
                        <div className={styles['modal-head']}>
                            <h2>Your recommendation feedback</h2>
                            <button type="button" className={styles['pill-btn']} onClick={() => setFbOpen(false)}>Done</button>
                        </div>
                        <div className={styles['fb-group']}>
                            <h3>Liked ({fbData.liked.length})</h3>
                            {fbData.liked.length === 0 ? <div className={styles['row-sub']}>No liked titles yet.</div> : (
                                <ul className={styles['fb-list']}>
                                    {fbData.liked.map((f) => (
                                        <li key={f.id} className={styles['fb-item']}>
                                            <a className={styles['fb-link']} href={`#/detail/${f.type}/${encodeURIComponent(f.id)}`} onClick={() => setFbOpen(false)}>
                                                {f.name}{f.year ? ` (${f.year})` : ''}
                                            </a>
                                            <button type="button" className={styles['pill-btn']} onClick={() => undoFeedback(f)}>Remove</button>
                                        </li>
                                    ))}
                                </ul>
                            )}
                        </div>
                        <div className={styles['fb-group']}>
                            <h3>Hidden / Not interested ({fbData.dismissed.length})</h3>
                            {fbData.dismissed.length === 0 ? <div className={styles['row-sub']}>No hidden titles.</div> : (
                                <ul className={styles['fb-list']}>
                                    {fbData.dismissed.map((f) => (
                                        <li key={f.id} className={styles['fb-item']}>
                                            <a className={styles['fb-link']} href={`#/detail/${f.type}/${encodeURIComponent(f.id)}`} onClick={() => setFbOpen(false)}>
                                                {f.name}{f.year ? ` (${f.year})` : ''}
                                            </a>
                                            <button type="button" className={styles['pill-btn']} onClick={() => undoFeedback(f)}>Restore</button>
                                        </li>
                                    ))}
                                </ul>
                            )}
                        </div>
                    </div>
                </div>
            ) : null}
        </div>
    );
};

const ForYouRoute = () => (
    <MainNavBars className={styles['route']} route={'foryou'}>
        <div className={styles['scroll']}>
            <ForYouPage />
        </div>
    </MainNavBars>
);

module.exports = ForYouRoute;
