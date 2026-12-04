// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "offline": "Download" on each file row of a title on the server (slot serverFileActions). Mac app only.

const React = require('react');
const PropTypes = require('prop-types');
const { formatBytes } = require('stremio/common/serverApi');
const { confirmDialog } = require('stremio/common/dialogs');
const { desktopOffline, entryFor, idOf, fileLabel, fileTitle } = require('./logic');
const { useOfflineState } = require('./useOfflineState');
const { useSubtitlePrefs } = require('./useSubtitlePrefs');

const FileButton = ({ item, file, label, className }) => {
    const states = useOfflineState();
    const prefs = useSubtitlePrefs();
    const api = desktopOffline();
    if (!api || !item || !file || !file.id) return null;
    const st = states[idOf(file.id)];
    const onClick = async () => {
        if (st && st.state === 'done') return api.open();
        if (st && (st.state === 'downloading' || st.state === 'queued')) {
            const what = `${item.title}${label && label !== '🎬' && label !== '—' ? ` ${label}` : ''}`;
            if (await confirmDialog({ title: `Cancel the download of ${what}?`, message: 'The part downloaded so far is deleted from this Mac. It stays on the server.', confirmLabel: 'Cancel download', danger: true })) {
                api.cancel(idOf(file.id));
            }
            return undefined;
        }
        return api.add([{ ...entryFor(item, file), ...prefs }]);
    };
    return (
        <button type="button" className={className} title={fileTitle(st, file.size, formatBytes)} onClick={onClick}>
            {fileLabel(st)}
        </button>
    );
};

FileButton.propTypes = { item: PropTypes.object, file: PropTypes.object, label: PropTypes.string, className: PropTypes.string };

module.exports = FileButton;
