// Copyright (C) 2017-2026 HomeBot Cinema
// Reusable list of torrent releases/packs with badges and one-click Queue to Transmission (staging folder).

const React = require('react');
const PropTypes = require('prop-types');
const { api, formatBytes } = require('stremio/common/serverApi');
const styles = require('./styles');

const Badges = ({ parsed }) => {
    if (!parsed) return null;
    return (
        <span className={styles['badges']}>
            {parsed.packLabel ? <span className={styles['badge-pack']}>{parsed.packLabel}</span> : null}
            {parsed.resolution ? <span className={styles['badge']}>{parsed.resolution}</span> : null}
            {parsed.source ? <span className={styles['badge']}>{parsed.source}</span> : null}
            {parsed.codec ? <span className={styles['badge']}>{parsed.codec}</span> : null}
            {parsed.hdr ? <span className={styles['badge-hdr']}>{parsed.hdr}</span> : null}
            {parsed.isCam ? <span className={styles['badge-warn']}>CAM</span> : null}
            {(parsed.languages || []).slice(0, 2).map((l) => (
                <span key={l} className={styles['badge-lang']}>{l}</span>
            ))}
        </span>
    );
};
Badges.propTypes = { parsed: PropTypes.object };

const ReleasesList = ({ items, meta, compact = false, onQueued }) => {
    const [busyKey, setBusyKey] = React.useState(null);
    const [statusMap, setStatusMap] = React.useState({});

    const queue = async (r) => {
        const key = r.guid || r.infoHash || r.title;
        setBusyKey(key);
        setStatusMap((m) => ({ ...m, [key]: { state: 'working' } }));
        try {
            const p = r.parsed || {};
            const targetMeta = {
                type: (meta && meta.type) || p.type || 'movie',
                title: (meta && meta.title) || p.title || r.title,
                showTitle: (meta && meta.showTitle) || ((meta && meta.type === 'series') || p.type === 'series' ? ((meta && meta.title) || p.title) : null),
                imdbId: (meta && meta.imdbId) || r.imdbId || null,
                tmdbId: (meta && meta.tmdbId) || r.tmdbId || null,
                season: p.season !== undefined && p.season !== null ? p.season : ((meta && meta.season) || null),
                episode: p.isPack ? null : (p.episode !== undefined && p.episode !== null ? p.episode : ((meta && meta.episode) || null)),
                year: (meta && meta.year) || p.year || null,
                poster: (meta && meta.poster) || null,
            };
            const res = await api('POST', '/api/torrents/grab', {
                title: r.title,
                indexer: r.indexer,
                magnetUrl: r.magnetUrl,
                downloadUrl: r.downloadUrl,
                infoUrl: r.infoUrl,
                infoHash: r.infoHash,
                isPack: !!p.isPack,
                meta: targetMeta,
            });
            setStatusMap((m) => ({ ...m, [key]: { state: 'done', dir: res.stagingDir } }));
            if (onQueued) onQueued(r, res);
        } catch (e) {
            setStatusMap((m) => ({ ...m, [key]: { state: 'error', msg: (e.data && e.data.message) || e.message } }));
        } finally {
            setBusyKey(null);
        }
    };

    if (!items || !items.length) return <div className={styles['empty']}>No matching releases found.</div>;

    return (
        <div className={compact ? styles['release-list-compact'] : styles['release-list']}>
            {items.map((r) => {
                const key = r.guid || r.infoHash || r.title;
                const st = statusMap[key];
                const isBusy = busyKey === key;
                const done = st && st.state === 'done';
                return (
                    <div key={key} className={styles['release-row']}>
                        <div className={styles['release-main']}>
                            <div className={styles['release-title']} title={r.title}>{r.title}</div>
                            <div className={styles['release-meta']}>
                                <Badges parsed={r.parsed} />
                                <span className={styles['meta-sep']}>{r.indexer}</span>
                                {r.size > 0 ? <span className={styles['meta-sep']}>{formatBytes(r.size)}</span> : null}
                                <span className={styles['swarm']} title="Seeders / Leechers">
                                    <span className={r.seeders > 0 ? styles['seeds'] : styles['seeds-zero']}>▲ {r.seeders}</span>
                                    <span className={styles['leech']}>▼ {r.leechers}</span>
                                </span>
                            </div>
                            {st && st.state === 'error' ? <div className={styles['row-err']}>{st.msg}</div> : null}
                            {done && st.dir ? <div className={styles['row-ok']}>Queued to staging ({st.dir})</div> : null}
                        </div>
                        <div className={styles['release-actions']}>
                            <button
                                type="button"
                                className={done ? styles['btn-done'] : styles['btn-queue']}
                                disabled={isBusy || done || (!r.magnetUrl && !r.downloadUrl && !r.infoHash && !r.infoUrl)}
                                onClick={() => queue(r)}
                            >
                                {done ? 'Queued' : (isBusy ? 'Queuing…' : 'Queue')}
                            </button>
                        </div>
                    </div>
                );
            })}
        </div>
    );
};

ReleasesList.propTypes = {
    items: PropTypes.array,
    meta: PropTypes.object,
    compact: PropTypes.bool,
    onQueued: PropTypes.func,
};

module.exports = ReleasesList;
