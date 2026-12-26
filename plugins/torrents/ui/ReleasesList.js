// Copyright (C) 2017-2026 HomeBot Cinema
// Reusable release list: upload date, Best Match badge, live swarm dot, On Server / Downloading % badge,
// direct Play (with season-pack episode picker for multi-file packs), and Download (with disk-space guard).

const React = require('react');
const PropTypes = require('prop-types');
const { useNavigate } = require('react-router');
const { useCore } = require('stremio/core');
const { api, formatBytes, serverPlayerPath } = require('stremio/common/serverApi');
const { confirmDialog } = require('stremio/common/dialogs');
const { formatUploadDate } = require('./helpers');
const styles = require('./styles');

const Badges = ({ parsed, qualityMatch, serverStatus }) => {
    if (!parsed) return null;
    return (
        <span className={styles['badges']}>
            {qualityMatch && qualityMatch.best ? <span className={styles['badge-best']} title={qualityMatch.profileName ? `Best match for ${qualityMatch.profileName}` : 'Best match'}>★ Best Match</span> : null}
            {serverStatus && serverStatus.onServer ? <span className={styles['badge-ok']}>On Server</span> : null}
            {serverStatus && serverStatus.downloading ? <span className={styles['badge-lang']}>Downloading {serverStatus.progress || 0}%</span> : null}
            {parsed.packLabel ? <span className={styles['badge-pack']}>{parsed.packLabel}</span> : null}
            {parsed.resolution ? <span className={styles['badge']}>{parsed.resolution}</span> : null}
            {parsed.source ? <span className={styles['badge']}>{parsed.source}</span> : null}
            {parsed.codec ? <span className={styles['badge']}>{parsed.codec}</span> : null}
            {parsed.hdr ? <span className={styles['badge-hdr']}>{parsed.hdr}</span> : null}
            {parsed.isCam ? <span className={styles['badge-warn']}>CAM / TS</span> : null}
            {(parsed.languages || []).slice(0, 2).map((l) => (
                <span key={l} className={styles['badge-lang']}>{l}</span>
            ))}
        </span>
    );
};
Badges.propTypes = { parsed: PropTypes.object, qualityMatch: PropTypes.object, serverStatus: PropTypes.object };

const SwarmDot = ({ health }) => {
    if (!health) return null;
    const v = String(health.verdict || health || '').toLowerCase();
    const cls = v === 'good' || v === 'live' ? styles['dot-live'] : (v === 'slow' ? styles['dot-slow'] : (v === 'dead' ? styles['dot-dead'] : styles['dot-unknown']));
    const label = v === 'good' || v === 'live' ? 'Live swarm' : (v === 'slow' ? 'Slow swarm' : (v === 'dead' ? 'Dead swarm' : 'Unchecked'));
    return <span className={cls} title={label} aria-label={label} />;
};
SwarmDot.propTypes = { health: PropTypes.oneOfType([PropTypes.object, PropTypes.string]) };

const ReleasesList = ({ items, meta, compact = false, probeHealth = null, onQueued }) => {
    const core = useCore();
    const navigate = useNavigate();
    const [busyKey, setBusyKey] = React.useState(null);
    const [playKey, setPlayKey] = React.useState(null);
    const [statusMap, setStatusMap] = React.useState({});
    const [packPicker, setPackPicker] = React.useState(null);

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

    const launchStream = async ({ r, infoHash, sources, fileIdx, overrideSeason, overrideEpisode }) => {
        const stream = {
            name: r.indexer || 'Torrent',
            description: r.title,
            infoHash,
            sources: Array.isArray(sources) ? sources : [],
            ...(Number.isInteger(fileIdx) ? { fileIdx } : {}),
        };
        const encoded = await core.transport.encodeStream(stream);
        if (typeof encoded !== 'string') throw new Error('Could not open stream in player.');
        const tm = targetMetaFor(r);
        navigate(serverPlayerPath(encoded, {
            type: tm.type,
            imdbId: tm.imdbId,
            season: Number.isInteger(overrideSeason) ? overrideSeason : (Number.isInteger(tm.season) ? tm.season : undefined),
            episode: Number.isInteger(overrideEpisode) ? overrideEpisode : (Number.isInteger(tm.episode) ? tm.episode : undefined),
        }));
    };

    const playNow = async (r) => {
        const key = r.guid || r.infoHash || r.title;
        setPlayKey(key);
        setStatusMap((m) => ({ ...m, [key]: { state: 'playing' } }));
        try {
            if (r.parsed && r.parsed.isPack) {
                setPackPicker({ release: r, loading: true, files: [], infoHash: null, sources: [], error: null });
                const pack = await api('POST', '/api/torrents/pack-files', {
                    title: r.title,
                    indexer: r.indexer,
                    magnetUrl: r.magnetUrl,
                    downloadUrl: r.downloadUrl,
                    infoUrl: r.infoUrl,
                    infoHash: r.infoHash,
                });
                if (pack && Array.isArray(pack.files) && pack.files.length > 1) {
                    setPackPicker({ release: r, loading: false, files: pack.files, infoHash: pack.infoHash, sources: pack.sources || [], error: null });
                    setStatusMap((m) => ({ ...m, [key]: null }));
                    return;
                }
                setPackPicker(null);
                if (pack && pack.infoHash) {
                    await launchStream({ r, infoHash: pack.infoHash, sources: pack.sources || [], fileIdx: pack.files && pack.files[0] ? pack.files[0].fileIdx : undefined });
                    return;
                }
            }
            const resolved = await api('POST', '/api/torrents/resolve', {
                title: r.title,
                indexer: r.indexer,
                magnetUrl: r.magnetUrl,
                downloadUrl: r.downloadUrl,
                infoUrl: r.infoUrl,
                infoHash: r.infoHash,
            });
            await launchStream({ r, infoHash: resolved.infoHash, sources: resolved.sources || [] });
        } catch (e) {
            setPackPicker(null);
            setStatusMap((m) => ({ ...m, [key]: { state: 'error', msg: (e.data && e.data.message) || e.message } }));
        } finally {
            setPlayKey(null);
        }
    };

    const download = async (r, force = false) => {
        const key = r.guid || r.infoHash || r.title;
        setBusyKey(key);
        setStatusMap((m) => ({ ...m, [key]: { state: 'working' } }));
        try {
            const p = r.parsed || {};
            const targetMeta = targetMetaFor(r);
            const res = await api('POST', '/api/torrents/grab', {
                title: r.title,
                indexer: r.indexer,
                size: r.size || 0,
                magnetUrl: r.magnetUrl,
                downloadUrl: r.downloadUrl,
                infoUrl: r.infoUrl,
                infoHash: r.infoHash,
                isPack: !!p.isPack,
                force,
                meta: targetMeta,
            });
            setStatusMap((m) => ({ ...m, [key]: { state: 'done', dir: res.stagingDir } }));
            if (onQueued) onQueued(r, res);
        } catch (e) {
            if (e.status === 409 && e.data && e.data.error === 'insufficient_space' && !force) {
                const ok = await confirmDialog(e.data.message || 'Low disk space. Download anyway?', { title: 'Low disk space', confirmText: 'Download anyway' });
                if (ok) {
                    setBusyKey(null);
                    return download(r, true);
                }
                setStatusMap((m) => ({ ...m, [key]: null }));
            } else {
                setStatusMap((m) => ({ ...m, [key]: { state: 'error', msg: (e.data && e.data.message) || e.message } }));
            }
        } finally {
            setBusyKey(null);
        }
    };

    if (!items || !items.length) return <div className={styles['empty']}>No matching releases found.</div>;

    return (
        <>
            <div className={compact ? styles['release-list-compact'] : styles['release-list']}>
                {items.map((r) => {
                    const key = r.guid || r.infoHash || r.title;
                    const st = statusMap[key];
                    const isBusy = busyKey === key;
                    const isPlaying = playKey === key;
                    const done = st && st.state === 'done';
                    const canAct = Boolean(r.magnetUrl || r.downloadUrl || r.infoHash || r.infoUrl);
                    const uploaded = formatUploadDate(r.publishDate);
                    const hashHealth = probeHealth && r.infoHash ? probeHealth[String(r.infoHash).toLowerCase()] : null;
                    return (
                        <div key={key} className={r.qualityMatch && r.qualityMatch.best ? styles['release-row-best'] : styles['release-row']}>
                            <div className={styles['release-main']}>
                                <div className={styles['release-title']} title={r.title}>{r.title}</div>
                                <div className={styles['release-meta']}>
                                    <Badges parsed={r.parsed} qualityMatch={r.qualityMatch} serverStatus={r.serverStatus} />
                                    <span className={styles['meta-sep']}>{r.indexer}</span>
                                    {r.size > 0 ? <span className={styles['meta-sep']}>{formatBytes(r.size)}</span> : null}
                                    {uploaded ? <span className={styles['meta-date']} title={String(r.publishDate)}>{uploaded}</span> : null}
                                    <span className={styles['swarm']} title="Seeders / Leechers">
                                        <SwarmDot health={hashHealth} />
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
                                    title={r.parsed && r.parsed.isPack ? 'Pick an episode to stream from this pack' : 'Stream directly in HomeBot Cinema'}
                                >
                                    {isPlaying ? 'Opening…' : (r.parsed && r.parsed.isPack ? '▶ Episodes' : '▶ Play')}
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

            {packPicker ? (
                <div className={styles['modal-backdrop']} role="dialog" aria-modal="true" onClick={() => setPackPicker(null)}>
                    <div className={styles['pack-modal']} onClick={(e) => e.stopPropagation()}>
                        <div className={styles['modal-head']}>
                            <div>
                                <h3 className={styles['modal-title']}>Choose episode to play</h3>
                                <div className={styles['muted']}>{packPicker.release.title}</div>
                            </div>
                            <button type="button" className={styles['btn']} onClick={() => setPackPicker(null)}>Close</button>
                        </div>
                        {packPicker.loading ? <div className={styles['empty']}>Fetching pack file list from streaming server…</div> : null}
                        {!packPicker.loading && packPicker.files.length > 0 ? (
                            <div className={styles['pack-files']}>
                                {packPicker.files.map((f) => (
                                    <button
                                        key={f.fileIdx}
                                        type="button"
                                        className={styles['pack-file-row']}
                                        onClick={async () => {
                                            const p = packPicker;
                                            const pKey = p.release.guid || p.release.infoHash || p.release.title;
                                            setPackPicker(null);
                                            try {
                                                await launchStream({
                                                    r: p.release,
                                                    infoHash: p.infoHash,
                                                    sources: p.sources,
                                                    fileIdx: f.fileIdx,
                                                    overrideSeason: f.season,
                                                    overrideEpisode: f.episode,
                                                });
                                            } catch (err) {
                                                setStatusMap((m) => ({ ...m, [pKey]: { state: 'error', msg: err.message } }));
                                            }
                                        }}
                                    >
                                        <span className={styles['badge-pack']}>{f.label}</span>
                                        <span className={styles['pack-file-name']}>{f.name}</span>
                                        {f.size > 0 ? <span className={styles['muted']}>{formatBytes(f.size)}</span> : null}
                                    </button>
                                ))}
                            </div>
                        ) : null}
                    </div>
                </div>
            ) : null}
        </>
    );
};

ReleasesList.propTypes = {
    items: PropTypes.array,
    meta: PropTypes.object,
    compact: PropTypes.bool,
    probeHealth: PropTypes.object,
    onQueued: PropTypes.func,
};

module.exports = ReleasesList;
