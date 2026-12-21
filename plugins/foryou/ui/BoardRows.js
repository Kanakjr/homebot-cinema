// Copyright (C) 2017-2026 HomeBot Cinema
// Single "Top Picks for <Profile>" row on Home (slot "boardRows"). All other personalized rows live on #/foryou.

const React = require('react');
const PropTypes = require('prop-types');
const RecoRow = require('./RecoRow');
const state = require('./state');
const styles = require('./styles');

const BoardRows = ({ profileId, excludeIds }) => {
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

    React.useEffect(() => {
        return state.subscribe(() => {
            load(true);
        });
    }, [load]);

    const onFeedback = React.useCallback(async (item, signal) => {
        setData((prev) => (prev ? { ...prev, rows: state.applyOptimisticFeedback(prev.rows, item.id, signal) } : prev));
        try {
            await state.sendFeedback({ imdbId: item.id, type: item.type, signal });
        } catch (_) {
            load(true);
        }
    }, [load]);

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
};

module.exports = BoardRows;
