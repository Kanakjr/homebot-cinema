// Copyright (C) 2017-2026 HomeBot Cinema
// Netflix-style recommendation card with match %, rating, server chip, Why? tooltip, and 👍/👎 actions.

const React = require('react');
const PropTypes = require('prop-types');
const classnames = require('classnames');
const styles = require('./styles');

const ThumbIcon = ({ down }) => (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" style={down ? { transform: 'rotate(180deg)' } : undefined}>
        <path d="M2 21h4V9H2v12zm20-11c0-1.1-.9-2-2-2h-6.31l.95-4.57.03-.32c0-.41-.17-.79-.44-1.06L13.17 1 6.59 7.59C6.22 7.95 6 8.45 6 9v10c0 1.1.9 2 2 2h9c.83 0 1.54-.5 1.84-1.22l3.02-7.05c.09-.23.14-.47.14-.73v-2z" />
    </svg>
);
ThumbIcon.propTypes = { down: PropTypes.bool };

const RecoCard = React.memo(({ item, onFeedback }) => {
    const [imgBroken, setImgBroken] = React.useState(false);
    const [showWhy, setShowWhy] = React.useState(false);
    const [busy, setBusy] = React.useState(false);

    const href = `#/detail/${item.type}/${encodeURIComponent(item.id)}`;
    const liked = item.feedback === 1;
    const reasonSummary = (item.reasons && item.reasons[0]) || (item.year ? String(item.year) : (item.type === 'series' ? 'Series' : 'Movie'));

    const act = (e, nextSignal) => {
        e.preventDefault();
        e.stopPropagation();
        if (busy || !onFeedback) return;
        setBusy(true);
        Promise.resolve(onFeedback(item, nextSignal)).finally(() => setBusy(false));
    };

    const toggleWhy = (e) => {
        e.preventDefault();
        e.stopPropagation();
        setShowWhy((v) => !v);
    };

    return (
        <div className={styles['card']} onMouseLeave={() => setShowWhy(false)}>
            <div className={styles['poster-box']}>
                <a className={styles['poster-link']} href={href} title={item.year ? `${item.name} (${item.year})` : item.name}>
                    {item.poster && !imgBroken ? (
                        <img className={styles['poster-img']} src={item.poster} alt={item.name} loading="lazy" decoding="async" onError={() => setImgBroken(true)} />
                    ) : (
                        <div className={styles['poster-fallback']}>{item.name}</div>
                    )}
                </a>
                {item.matchPct ? (
                    <span className={styles['match-badge']}>{item.matchPct}%</span>
                ) : null}
                {item.rating ? (
                    <span className={styles['rating-badge']}>★ {Number(item.rating).toFixed(1)}</span>
                ) : null}
                {item.onServer ? (
                    <span className={styles['server-badge']}>On server</span>
                ) : null}
                <div className={styles['card-actions']}>
                    <button
                        type="button"
                        className={classnames(styles['icon-btn'], { [styles['liked']]: liked })}
                        title={liked ? 'Remove like' : 'More like this'}
                        aria-label={liked ? `Remove like for ${item.name}` : `Like ${item.name}`}
                        aria-pressed={liked}
                        disabled={busy}
                        onClick={(e) => act(e, liked ? 0 : 1)}
                    >
                        <ThumbIcon />
                    </button>
                    <button
                        type="button"
                        className={styles['icon-btn']}
                        title="Not interested"
                        aria-label={`Not interested in ${item.name}`}
                        disabled={busy}
                        onClick={(e) => act(e, -1)}
                    >
                        <ThumbIcon down />
                    </button>
                </div>
            </div>

            {showWhy ? (
                <div className={styles['why-popover']} role="dialog" aria-label={`Why ${item.name} was recommended`}>
                    <div className={styles['why-head']}>
                        <span>{item.matchPct ? `${item.matchPct}% local match` : 'Why this pick'}</span>
                        <button type="button" className={styles['why-close']} aria-label="Close explanation" onClick={toggleWhy}>×</button>
                    </div>
                    <ul>
                        {(item.reasons && item.reasons.length ? item.reasons : ['Matches your profile taste']).map((r) => (
                            <li key={r}>{r}</li>
                        ))}
                    </ul>
                </div>
            ) : null}

            <div className={styles['card-meta']}>
                <a className={styles['card-name']} href={href}>{item.name}</a>
                <div className={styles['card-reason-row']}>
                    <span className={styles['card-reason']} title={reasonSummary}>{reasonSummary}</span>
                    <button type="button" className={styles['why-btn']} onClick={toggleWhy} aria-expanded={showWhy}>
                        Why?
                    </button>
                </div>
            </div>
        </div>
    );
});

RecoCard.displayName = 'RecoCard';

RecoCard.propTypes = {
    item: PropTypes.shape({
        id: PropTypes.string.isRequired,
        type: PropTypes.string.isRequired,
        name: PropTypes.string.isRequired,
        year: PropTypes.number,
        poster: PropTypes.string,
        rating: PropTypes.number,
        matchPct: PropTypes.number,
        onServer: PropTypes.bool,
        feedback: PropTypes.number,
        reasons: PropTypes.arrayOf(PropTypes.string),
    }).isRequired,
    onFeedback: PropTypes.func,
};

module.exports = RecoCard;
