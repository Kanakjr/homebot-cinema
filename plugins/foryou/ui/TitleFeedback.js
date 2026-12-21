// Copyright (C) 2017-2026 HomeBot Cinema
// Compact match score & 👍/👎 feedback bar on title detail pages (slot "metaDetailsSections").

const React = require('react');
const PropTypes = require('prop-types');
const classnames = require('classnames');
const { api } = require('stremio/common/serverApi');
const state = require('./state');
const styles = require('./styles');

const TitleFeedback = ({ type, id }) => {
    const [info, setInfo] = React.useState(null);
    const [busy, setBusy] = React.useState(false);

    React.useEffect(() => {
        setInfo(null);
        if ((type !== 'movie' && type !== 'series') || !/^tt\d+$/.test(id || '')) return undefined;
        let alive = true;
        api('GET', `/api/foryou/title/${type}/${encodeURIComponent(id)}`)
            .then((r) => { if (alive) setInfo(r); })
            .catch(() => null);
        return () => { alive = false; };
    }, [type, id]);

    if (!info || info.kidBlocked) return null;

    const signal = info.feedback || 0;
    const toggle = async (next) => {
        if (busy) return;
        const target = signal === next ? 0 : next;
        setBusy(true);
        setInfo((prev) => (prev ? { ...prev, feedback: target } : prev));
        try {
            await state.sendFeedback({ imdbId: id, type, signal: target });
        } catch (_) {
            setInfo((prev) => (prev ? { ...prev, feedback: signal } : prev));
        } finally {
            setBusy(false);
        }
    };

    return (
        <div className={styles['feedback-bar']}>
            {info.matchPct ? (
                <span className={styles['feedback-match']}>{info.matchPct}% Match</span>
            ) : null}
            <span className={styles['feedback-reason']}>
                {info.reasons && info.reasons.length ? info.reasons.join(' · ') : 'Tune your For You picks'}
            </span>
            <button
                type="button"
                className={classnames(styles['pill-btn'], { [styles['active']]: signal === 1 })}
                aria-pressed={signal === 1}
                disabled={busy}
                onClick={() => toggle(1)}
            >
                {signal === 1 ? 'Liked' : 'Like'}
            </button>
            <button
                type="button"
                className={classnames(styles['pill-btn'], { [styles['active']]: signal === -1 })}
                aria-pressed={signal === -1}
                disabled={busy}
                onClick={() => toggle(-1)}
            >
                {signal === -1 ? 'Hidden' : 'Not interested'}
            </button>
        </div>
    );
};

TitleFeedback.propTypes = { type: PropTypes.string, id: PropTypes.string };

module.exports = TitleFeedback;
