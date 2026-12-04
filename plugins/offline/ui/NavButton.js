// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "offline": downloads in the top bar (slot navButtons), with the number still running. Opens the downloads
// page, which also works without a connection: the Mac app's own, or /offline.html in a browser.

const React = require('react');
const PropTypes = require('prop-types');
const { Button } = require('stremio/components');
const { activeCount, wordsFor } = require('./logic');
const { offlineApi } = require('./api');
const { useOfflineState } = require('./useOfflineState');

const NavButton = ({ className, iconClassName }) => {
    const states = useOfflineState();
    const api = offlineApi();
    if (!api) return null;
    const w = wordsFor(api);
    const running = activeCount(states);
    const where = w.kind === 'browser' ? 'Downloads' : 'On this Mac';
    const title = running ? `${where}: ${running} downloading` : `${where}: what you can watch offline`;
    return (
        <Button className={className} title={title} aria-label={title} tabIndex={-1} onClick={() => api.open()}>
            <div style={{ position: 'relative', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                <svg className={iconClassName} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                    <path d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z" />
                </svg>
                {running ? (
                    <span
                        style={{
                            position: 'absolute', top: -6, right: -8, minWidth: 15, height: 15, padding: '0 3px', borderRadius: 8,
                            background: 'var(--primary-accent-color, #F27A24)', color: '#111', fontSize: '0.6rem', fontWeight: 800,
                            display: 'flex', alignItems: 'center', justifyContent: 'center',
                        }}
                    >
                        {running}
                    </span>
                ) : null}
            </div>
        </Button>
    );
};

NavButton.propTypes = { className: PropTypes.string, iconClassName: PropTypes.string };

module.exports = NavButton;
