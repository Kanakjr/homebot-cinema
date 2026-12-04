// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "offline": "Download" on each file row of a title on the server (slot serverFileActions). Mac app or browser.

const React = require('react');
const PropTypes = require('prop-types');
const { formatBytes } = require('stremio/common/serverApi');
const { confirmDialog } = require('stremio/common/dialogs');
const { entryFor, idOf, fileLabel, fileTitle, wordsFor } = require('./logic');
const { offlineApi } = require('./api');
const { useOfflineState } = require('./useOfflineState');
const { useSubtitlePrefs } = require('./useSubtitlePrefs');

const FileButton = ({ item, file, label, className }) => {
    const states = useOfflineState();
    const prefs = useSubtitlePrefs();
    const api = offlineApi();
    if (!api || !item || !file || !file.id) return null;
    const w = wordsFor(api);
    const st = states[idOf(file.id)];
    const onClick = async () => {
        if (st && st.state === 'done') return api.open();
        if (st && (st.state === 'downloading' || st.state === 'queued')) {
            const what = `${item.title}${label && label !== '🎬' && label !== '—' ? ` ${label}` : ''}`;
            if (await confirmDialog({ title: `Cancel the download of ${what}?`, message: `The part downloaded so far is deleted from ${w.here}. It stays on the server.`, confirmLabel: 'Cancel download', danger: true })) {
                api.cancel(idOf(file.id));
            }
            return undefined;
        }
        return api.add([{ ...entryFor(item, file), ...prefs }]);
    };
    return (
        <button type="button" className={className} title={fileTitle(st, file.size, formatBytes, w)} onClick={onClick}>
            {fileLabel(st, w)}
        </button>
    );
};

FileButton.propTypes = { item: PropTypes.object, file: PropTypes.object, label: PropTypes.string, className: PropTypes.string };

module.exports = FileButton;
