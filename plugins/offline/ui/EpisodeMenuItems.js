// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "offline": the right-click menu of each episode in a show's list (slot videoMenuItems): "Download to this Mac",
// or where the download is (a click shows the downloads) and "Cancel download".

const React = require('react');
const PropTypes = require('prop-types');
const { byVideo, episodeOf, episodeView, wordsFor } = require('./logic');
const { offlineApiV2 } = require('./api');
const { useOfflineState } = require('./useOfflineState');
const { useTake } = require('./useTake');

const EpisodeMenuItems = ({ meta, video, closeMenu, Option }) => {
    const states = useOfflineState();
    const ep = React.useMemo(() => episodeOf(meta, video), [meta, video]);
    const { take } = useTake(meta);
    const app = offlineApiV2();
    if (!app || !ep || !Option) return null;
    const byVid = byVideo(states);
    const st = byVid[ep.id];
    const view = episodeView(st, wordsFor(app));
    const run = (fn) => (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (typeof closeMenu === 'function') closeMenu();
        fn();
    };
    return (
        <React.Fragment>
            <Option label={view.menu} title={view.title} onClick={run(() => (view.click === 'get' ? take([ep], byVid) : app.open()))} />
            {view.cancel && st ? <Option label={'Cancel download'} onClick={run(() => app.cancel(st.id))} /> : null}
        </React.Fragment>
    );
};

EpisodeMenuItems.propTypes = { meta: PropTypes.object, video: PropTypes.object, closeMenu: PropTypes.func, Option: PropTypes.elementType };

module.exports = EpisodeMenuItems;
