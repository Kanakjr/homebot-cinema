// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "vault": thumbnail loader using X-Vault-Token (no ?vt= query leak) and memory object URLs.

const React = require('react');
const PropTypes = require('prop-types');
const V = require('./vaultState');
const styles = require('./styles.less');

const Thumb = ({ id, label, version = 0, className }) => {
    const [src, setSrc] = React.useState(null);
    const [failed, setFailed] = React.useState(false);

    React.useEffect(() => {
        if (!id) return undefined;
        let revoked = null;
        const ac = new AbortController();
        setFailed(false);
        setSrc(null);
        V.fetchThumbUrl(id, ac.signal)
            .then((url) => { revoked = url; setSrc(url); })
            .catch(() => { if (!ac.signal.aborted) setFailed(true); });
        return () => {
            ac.abort();
            if (revoked) URL.revokeObjectURL(revoked);
        };
    }, [id, version]);

    if (failed || !id) return <div className={className || styles['thumb-empty']}>{label}</div>;
    if (!src) return <div className={className || styles['thumb-empty']} />;
    return <img className={styles['thumb-img']} src={src} alt="" onError={() => setFailed(true)} />;
};

Thumb.propTypes = {
    id: PropTypes.number,
    label: PropTypes.string,
    version: PropTypes.number,
    className: PropTypes.string,
};

module.exports = Thumb;
