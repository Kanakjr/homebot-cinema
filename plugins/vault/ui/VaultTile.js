// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "vault": the "Locked folder" tile at the end of Server library. Only for the admin on the owner profile (the
// server answers 403 to anyone else, and then nothing is shown). It never shows what is inside.

const React = require('react');
const PropTypes = require('prop-types');
const { api } = require('stremio/common/serverApi');
const styles = require('./styles.less');

const LockIcon = () => (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="4" y="11" width="16" height="10" rx="2" />
        <path d="M8 11V7a4 4 0 0 1 8 0v4" />
    </svg>
);

const VaultTile = ({ admin, variant }) => {
    const [status, setStatus] = React.useState(null);
    React.useEffect(() => {
        if (!admin) return undefined;
        let alive = true;
        api('GET', '/api/vault/status').then((s) => { if (alive) setStatus(s); }).catch(() => { if (alive) setStatus(null); });
        return () => { alive = false; };
    }, [admin]);
    if (!admin || !status) return null;
    if (variant === 'action') {
        const title = !status.configured ? 'Locked folder (set up)' : (status.online ? 'Locked folder' : 'Locked folder (drive offline)');
        return (
            <a className={styles['action-btn']} href="#/vault" title={title} aria-label={title}>
                <LockIcon />
            </a>
        );
    }
    const sub = !status.configured ? 'Set a passcode to start' : (status.online ? 'Opens with your passcode' : 'Drive not connected');
    return (
        <a className={styles['tile']} href="#/vault">
            <span className={styles['tile-icon']} aria-hidden="true">🔒</span>
            <span className={styles['tile-text']}>
                <span className={styles['tile-title']}>Locked folder</span>
                <span className={styles['tile-sub']}>{sub}</span>
            </span>
            <span className={styles['tile-go']} aria-hidden="true">›</span>
        </a>
    );
};
VaultTile.propTypes = { admin: PropTypes.bool, variant: PropTypes.string };

module.exports = VaultTile;
