// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "offline": "Download to Mac" (movie) or "Download season N" (series) in a title's hero buttons
// (slot serverTitleActions). Mac app or browser.

const React = require('react');
const PropTypes = require('prop-types');
const { formatBytes } = require('stremio/common/serverApi');
const { titleEntries, summarize, titleLabel, toRequest, wordsFor } = require('./logic');
const { offlineApi } = require('./api');
const { useOfflineState } = require('./useOfflineState');
const { useSubtitlePrefs } = require('./useSubtitlePrefs');

const TitleButton = ({ item, season, className }) => {
    const states = useOfflineState();
    const prefs = useSubtitlePrefs();
    const api = offlineApi();
    const entries = React.useMemo(() => titleEntries(item, season), [item, season]);
    if (!api || !entries.length) return null;
    const sum = summarize(entries, states);
    const w = wordsFor(api);
    const onClick = () => {
        const wanted = toRequest(entries, states);
        if (wanted.length) api.add(wanted.map((e) => ({ ...e, ...prefs }))); else api.open();
    };
    const tip = sum.done === sum.total ? `Open your downloads (${w.here})`
        : `Downloads keep going in the background while ${w.keepOpen} is open, and resume after a dropped connection`;
    return (
        <button type="button" className={className} title={tip} onClick={onClick}>
            {titleLabel(item, season, sum, formatBytes, w)}
        </button>
    );
};

TitleButton.propTypes = { item: PropTypes.object, season: PropTypes.number, className: PropTypes.string };

module.exports = TitleButton;
