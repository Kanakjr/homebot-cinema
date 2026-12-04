// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "offline": a download button on each episode of a show's list (slot videoRowActions). One click downloads the
// episode (the server gets it first when it does not hold it); then the button shows where it is: waiting for the
// server, a progress ring, ✓ when it is here (a click shows the downloads), ! when it stopped (a click tries again).

const React = require('react');
const PropTypes = require('prop-types');
const classnames = require('classnames');
const { byVideo, episodeOf, episodeView, wordsFor } = require('./logic');
const { offlineApiV2 } = require('./api');
const { useOfflineState } = require('./useOfflineState');
const { useTake } = require('./useTake');
const styles = require('./offline.less');

const R = 15; // ring radius in a 34×34 box
const C = 2 * Math.PI * R;

const Arrow = () => (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M12 4v11M7.5 10.5 12 15l4.5-4.5M5.5 19.5h13" />
    </svg>
);
const Check = () => (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M5.5 12.5l4 4 9-9" />
    </svg>
);
const Clock = () => (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="12" cy="12" r="8" /><path d="M12 8v4.5l3 1.8" />
    </svg>
);
const Alert = () => (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true">
        <path d="M12 6.5v7" /><circle cx="12" cy="17.5" r="0.4" fill="currentColor" />
    </svg>
);
const Ring = ({ progress }) => (
    <svg className={styles['ring']} viewBox="0 0 34 34" aria-hidden="true">
        <circle cx="17" cy="17" r={R} fill="none" stroke="rgba(255,255,255,0.18)" strokeWidth="2.5" />
        <circle cx="17" cy="17" r={R} fill="none" stroke="var(--primary-accent-color)" strokeWidth="2.5" strokeLinecap="round"
            strokeDasharray={C} strokeDashoffset={C * (1 - Math.max(0.03, progress))} transform="rotate(-90 17 17)" />
    </svg>
);
Ring.propTypes = { progress: PropTypes.number };

const EpisodeButton = ({ meta, video }) => {
    const states = useOfflineState();
    const ep = React.useMemo(() => episodeOf(meta, video), [meta, video]);
    const { take, busy } = useTake(meta);
    const app = offlineApiV2();
    if (!app || !ep) return null;
    const byVid = byVideo(states);
    const view = episodeView(byVid[ep.id], wordsFor(app));
    const onClick = (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (busy) return;
        if (view.click === 'get') take([ep], byVid);
        else app.open();
    };
    const title = busy ? 'Asking the server…' : view.title;
    return (
        <button type="button" className={classnames(styles['ep-btn'], styles[view.kind], { [styles['busy']]: busy })} title={title} aria-label={title} onClick={onClick}>
            {view.kind === 'active' ? <React.Fragment><Ring progress={view.progress} /><Arrow /></React.Fragment>
                : view.kind === 'done' ? <Check />
                    : view.kind === 'waiting' ? <Clock />
                        : view.kind === 'stopped' ? <Alert />
                            : <Arrow />}
        </button>
    );
};

EpisodeButton.propTypes = { meta: PropTypes.object, video: PropTypes.object };

module.exports = EpisodeButton;
