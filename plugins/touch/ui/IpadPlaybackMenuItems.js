// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "touch": iPadOS-only Picture in Picture and AirPlay entries in the player's More menu.

const React = require('react');
const PropTypes = require('prop-types');
const { ipadPlaybackFeatures } = require('./detect');

function sendShell(method) {
    try {
        const msg = JSON.stringify({ id: 0, type: 6, args: [method] });
        if (window.chrome && window.chrome.webview && typeof window.chrome.webview.postMessage === 'function') {
            window.chrome.webview.postMessage(msg);
        } else if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.shell) {
            window.webkit.messageHandlers.shell.postMessage(msg);
        }
    } catch (_) {
        // ignore outside native shell
    }
}

const IpadPlaybackMenuItems = ({ Option, closeMenu }) => {
    const features = ipadPlaybackFeatures();

    const onPip = React.useCallback(() => {
        if (typeof closeMenu === 'function') closeMenu();
        sendShell('ipad-pip-toggle');
    }, [closeMenu]);

    const onAirPlay = React.useCallback(() => {
        if (typeof closeMenu === 'function') closeMenu();
        sendShell('ipad-airplay-pick');
    }, [closeMenu]);

    if (!Option || (!features.pip && !features.airplay)) return null;

    return (
        <React.Fragment>
            {features.pip ? <Option icon={'aspect-ratio'} label={'Picture in Picture'} onClick={onPip} /> : null}
            {features.airplay ? <Option icon={'cast'} label={'AirPlay'} onClick={onAirPlay} /> : null}
        </React.Fragment>
    );
};

IpadPlaybackMenuItems.propTypes = {
    Option: PropTypes.elementType,
    closeMenu: PropTypes.func,
};

module.exports = IpadPlaybackMenuItems;
