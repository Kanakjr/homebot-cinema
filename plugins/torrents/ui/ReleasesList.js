// Copyright (C) 2017-2026 HomeBot Cinema
// Reusable list of torrent releases/packs with upload date, badges, direct Play (streaming server), and Download (staging).

const React = require('react');
const PropTypes = require('prop-types');
const { useNavigate } = require('react-router');
const { useCore } = require('stremio/core');
const { api, formatBytes, serverPlayerPath } = require('stremio/common/serverApi');
const styles = require('./styles');

const formatUploadDate = (raw) => {
    if (!raw) return null;
    const s = String(raw).trim();
    if (!s) return null;
    // ISO timestamps from Prowlarr (e.g. "2026-12-23T14:20:00Z")
    if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
        const ts = Date.parse(s);
        if (Number.isFinite(ts)) {
            const diffHours = Math.round((Date.now() - ts) / 3600000);
            if (diffHours < 1) return 'just now';
            if (diffHours < 24) return `${diffHours}h ago`;
            const days = Math.round(diffHours / 24);
            if (days === 1) return '1d ago';
            if (days < 14) return `${days}d ago`;
            try {
                return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: days > 300 ? 'numeric' : undefined });
            } catch (_) {
                return s.slice(0, 10);
            }
        }
    }
    // Chart-formatted date strings (e.g. "8pm Dec. 23rd" or "Dec. 20th '26")
    return s.replace(/^\d{1,2}(:\d{2})?\s*(am|pm)\s+/i, '').replace(/\./g, '').trim();
};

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
    const core = useCore();
    const navigate = useNavigate();
    const [busyKey, setBusyKey] = React.useState(null);
    const [playKey, setPlayKey] = React.useState(null);
    const [statusMap, setStatusMap] = React.useState({});

    const targetMetaFor = (r) => {
        const p = r.parsed || {};
        return {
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
    };

    const playNow = async (r) => {
        const key = r.guid || r.infoHash || r.title;
        setPlayKey(key);
        setStatusMap((m) => ({ ...m, [key]: { state: 'playing' } }));
        try {
            const resolved = await api('POST', '/api/torrents/resolve', {
                title: r.title,
                magnetUrl: r.magnetUrl,
                downloadUrl: r.downloadUrl,
                infoUrl: r.infoUrl,
                infoHash: r.infoHash,
            });
            const stream = {
                name: r.indexer || 'Torrent',
                description: r.title,
                infoHash: resolved.infoHash,
                sources: Array.isArray(resolved.sources) ? resolved.sources : [],
            };
            const encoded = await core.transport.encodeStream(stream);
            if (typeof encoded !== 'string') throw new Error('Could not open stream in player.');
            const tm = targetMetaFor(r);
            navigate(serverPlayerPath(encoded, {
                type: tm.type,
                imdbId: tm.imdbId,
                season: Number.isInteger(tm.season) ? tm.season : undefined,
                episode: Number.isInteger(tm.episode) ? tm.episode : undefined,
            }));
        } catch (e) {
            setStatusMap((m) => ({ ...m, [key]: { state: 'error', msg: (e.data && e.data.message) || e.message } }));
        } finally {
            setPlayKey(null);
        }
    };

    const download = async (r) => {
        const key = r.guid || r.infoHash || r.title;
        setBusyKey(key);
        setStatusMap((m) => ({ ...m, [key]: { state: 'working' } }));
        try {
            const p = r.parsed || {};
            const targetMeta = targetMetaFor(r);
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
                const isPlaying = playKey === key;
                const done = st && st.state === 'done';
                const canAct = Boolean(r.magnetUrl || r.downloadUrl || r.infoHash || r.infoUrl);
                const uploaded = formatUploadDate(r.publishDate);
                return (
                    <div key={key} className={styles['release-row']}>
                        <div className={styles['release-main']}>
                            <div className={styles['release-title']} title={r.title}>{r.title}</div>
                            <div className={styles['release-meta']}>
                                <Badges parsed={r.parsed} />
                                <span className={styles['meta-sep']}>{r.indexer}</span>
                                {r.size > 0 ? <span className={styles['meta-sep']}>{formatBytes(r.size)}</span> : null}
                                {uploaded ? <span className={styles['meta-date']} title={String(r.publishDate)}>{uploaded}</span> : null}
                                <span className={styles['swarm']} title="Seeders / Leechers">
                                    <span className={r.seeders > 0 ? styles['seeds'] : styles['seeds-zero']}>▲ {r.seeders}</span>
                                    <span className={styles['leech']}>▼ {r.leechers}</span>
                                </span>
                            </div>
                            {st && st.state === 'error' ? <div className={styles['row-err']}>{st.msg}</div> : null}
                            {done && st.dir ? <div className={styles['row-ok']}>Added to staging ({st.dir})</div> : null}
                        </div>
                        <div className={styles['release-actions']}>
                            <button
                                type="button"
                                className={styles['btn-play']}
                                disabled={isPlaying || isBusy || !canAct}
                                onClick={() => playNow(r)}
                                title="Stream directly in HomeBot Cinema"
                            >
                                {isPlaying ? 'Opening…' : '▶ Play'}
                            </button>
                            <button
                                type="button"
                                className={done ? styles['btn-done'] : styles['btn-queue']}
                                disabled={isBusy || isPlaying || done || !canAct}
                                onClick={() => download(r)}
                                title="Send to Transmission staging folder"
                            >
                                {done ? 'Added' : (isBusy ? 'Adding…' : 'Download')}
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
