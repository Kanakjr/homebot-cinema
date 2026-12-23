// Copyright (C) 2017-2026 HomeBot Cinema
// Single "Top Picks for <Profile>" row on Home (slot "boardRows"). All other personalized rows live on #/foryou.

const React = require('react');
const PropTypes = require('prop-types');
const RecoRow = require('./RecoRow');
const state = require('./state');
const styles = require('./styles');

const BoardRows = ({ profileId, excludeIds, onHeroItems }) => {
    const [data, setData] = React.useState(null);
    const [loading, setLoading] = React.useState(true);

    const excludeKey = Array.isArray(excludeIds) ? excludeIds.join(',') : '';

    const load = React.useCallback((force = false) => {
        let alive = true;
        const ids = excludeKey ? excludeKey.split(',').filter(Boolean) : [];
        state.fetchRows({ profileId, scope: 'board', excludeIds: ids, force })
            .then((res) => { if (alive) setData(res); })
            .catch(() => null)
            .finally(() => { if (alive) setLoading(false); });
        return () => { alive = false; };
    }, [profileId, excludeKey]);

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

    const onFeedback = React.useCallback(async (item, signal) => {
        setData((prev) => (prev ? { ...prev, rows: state.applyOptimisticFeedback(prev.rows, item.id, signal) } : prev));
        try {
            await state.sendFeedback({ imdbId: item.id, type: item.type, signal });
        } catch (_) {
            load(true);
        }
    }, [load]);

    // Feed personalized picks into the Home hero banner (zero extra API requests)
    React.useEffect(() => {
        if (typeof onHeroItems !== 'function') return;
        const rows = data && Array.isArray(data.rows) ? data.rows : [];
        if (rows.length === 0) {
            onHeroItems([]);
            return;
        }
        const preferred = [];
        const seen = new Set();
        for (const r of rows) {
            for (const item of (Array.isArray(r.items) ? r.items : [])) {
                if (!item || !item.id || seen.has(item.id)) continue;
                seen.add(item.id);
                preferred.push({
                    id: item.id,
                    type: item.type,
                    name: item.name,
                    poster: item.poster,
                    releaseInfo: item.year ? String(item.year) : undefined,
                    imdbRating: item.rating ? String(Number(item.rating).toFixed(1)) : undefined,
                    description: Array.isArray(item.reasons) && item.reasons.length ? item.reasons.join(' · ') : undefined,
                });
                if (preferred.length >= 12) break;
            }
            if (preferred.length >= 12) break;
        }
        onHeroItems(preferred);
    }, [data, onHeroItems]);

    if (loading && !data) {
        return (
            <div className={styles['board-section']} aria-busy="true">
                <div className={styles['row-head']}>
                    <div className={styles['row-title']}>Top Picks for You</div>
                </div>
                <div className={styles['skeleton-rail']}>
                    {[0, 1, 2, 3, 4, 5].map((i) => <div key={i} className={styles['skeleton-card']} />)}
                </div>
            </div>
        );
    }

    const topPicks = data && Array.isArray(data.rows) ? (data.rows.find((r) => r.id === 'top-picks') || data.rows[0]) : null;
    if (!topPicks || !Array.isArray(topPicks.items) || topPicks.items.length === 0) return null;

    return (
        <div className={styles['board-section']}>
            <RecoRow
                row={topPicks}
                onFeedback={onFeedback}
                seeAllHref={'#/foryou'}
                seeAllLabel={'All For You →'}
                badge={data.profile && data.profile.isKid ? 'Kids' : null}
            />
        </div>
    );
};

BoardRows.propTypes = {
    profileId: PropTypes.oneOfType([PropTypes.string, PropTypes.number]),
    excludeIds: PropTypes.arrayOf(PropTypes.string),
    onHeroItems: PropTypes.func,
};

module.exports = BoardRows;
