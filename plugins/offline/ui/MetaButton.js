// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "offline": "Download to Mac" on any title page (slot metaDownloadActions), also for titles the server does not
// hold yet: the server gets them first (POST /api/offline/fetch, the way Sentinel does) and the Mac app downloads each
// once it is in the library. Mac app 0.3.0 and later, or a browser that can keep downloads. Single episodes have their
// own button on each row of the list (EpisodeButton.js); this one is for the movie, the episode open, or whole seasons.
// The menu is core's Popup in a portal: the bar's backdrop filter and the interface zoom would misplace a fixed menu.

const React = require('react');
const PropTypes = require('prop-types');
const classnames = require('classnames');
const { Popup } = require('stremio/components');
const { byVideo, metaChoices, videoSummary, choiceStatus, videoLabel, wordsFor } = require('./logic');
const { offlineApiV2 } = require('./api');
const { useOfflineState } = require('./useOfflineState');
const { useTake } = require('./useTake');
const styles = require('./offline.less');

const MetaButton = ({ meta, video, qualityProfileId, className }) => {
    const states = useOfflineState();
    const app = offlineApiV2();
    const [open, setOpen] = React.useState(false);
    const close = React.useCallback(() => setOpen(false), []);
    const choices = React.useMemo(() => metaChoices(meta, video), [meta, video]);
    const { take, busy } = useTake(meta, qualityProfileId);

    const metaId = meta ? meta.id : null;
    const videoId = video ? video.id : null;
    React.useEffect(() => { setOpen(false); }, [metaId, videoId]);

    if (!app || !choices.length) return null;
    const w = wordsFor(app);
    const byVid = byVideo(states);
    const single = choices.length === 1;
    const current = videoSummary(choices[0].videos, byVid);
    const label = busy ? 'Asking the server…' : single || choices[0].key === 'episode' ? videoLabel(current, w) : `⬇ ${w.dl}`;
    const tip = single ? (choiceStatus(current, w) || `Download ${w.to} to watch without a connection. If the server does not have it yet, it gets it first.`)
        : `Download ${w.to} to watch without a connection. Episodes the server does not have yet are fetched there first.`;
    const pick = (choice) => {
        setOpen(false);
        take(choice.videos, byVid);
    };
    const onClick = () => {
        if (busy) return;
        if (single) pick(choices[0]);
        else setOpen((o) => !o);
    };

    return (
        <Popup
            open={open && !single}
            portal={true}
            menuClassName={styles['menu']}
            onCloseRequest={close}
            renderLabel={({ ref, className: popupClassName }) => (
                <button ref={ref} type="button" className={classnames(className, popupClassName)} title={tip} disabled={busy}
                    aria-haspopup={single ? undefined : 'menu'} aria-expanded={single ? undefined : open} onClick={onClick}>
                    {label}{single ? null : ' ▾'}
                </button>
            )}
            renderMenu={() => (
                <div role="menu">
                    <div className={styles['menu-title']}>{`Download ${w.to}`}</div>
                    {choices.map((c) => {
                        const status = choiceStatus(videoSummary(c.videos, byVid), w);
                        return (
                            <button key={c.key} type="button" role="menuitem" className={styles['menu-item']} onClick={() => pick(c)}>
                                {c.label}
                                {status ? <span className={styles['menu-sub']}>{status}</span> : null}
                            </button>
                        );
                    })}
                </div>
            )}
        />
    );
};

MetaButton.propTypes = { meta: PropTypes.object, video: PropTypes.object, qualityProfileId: PropTypes.number, className: PropTypes.string };

module.exports = MetaButton;
