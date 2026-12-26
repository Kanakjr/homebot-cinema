// Copyright (C) 2017-2026 HomeBot Cinema
// Admin > Torrents tab: Prowlarr health, indexer list, disk usage, staged downloads organizer (preview | move | hardlink),
// configurable folders, 6-hour refresh interval, min seeders, and disk reserve.

const React = require('react');
const PropTypes = require('prop-types');
const { api } = require('stremio/common/serverApi');
const styles = require('./styles');

const AdminTorrents = ({ onError }) => {
    const [status, setStatus] = React.useState(null);
    const [staging, setStaging] = React.useState(null);
    const [form, setForm] = React.useState({
        stagingDir: '/downloads/cinema',
        moviesDir: '/Movies',
        tvDir: '/TV',
        refreshMinutes: 360,
        minSeeders: 2,
        organizeMode: 'preview',
        minFreeGB: 2,
    });
    const [saving, setSaving] = React.useState(false);
    const [refreshing, setRefreshing] = React.useState(false);
    const [organizing, setOrganizing] = React.useState(false);
    const [notice, setNotice] = React.useState(null);

    const load = React.useCallback(async () => {
        try {
            const [st, cfg, stg] = await Promise.all([
                api('GET', '/api/torrents/status'),
                api('GET', '/api/torrents/settings'),
                api('GET', '/api/torrents/staging').catch(() => null),
            ]);
            setStatus(st);
            setStaging(stg);
            if (cfg && cfg.settings) setForm(cfg.settings);
        } catch (e) {
            if (onError) onError(e.message);
        }
    }, [onError]);

    React.useEffect(() => { load(); }, [load]);

    const save = async (e) => {
        e.preventDefault();
        setSaving(true);
        setNotice(null);
        try {
            const res = await api('PUT', '/api/torrents/settings', {
                stagingDir: form.stagingDir,
                moviesDir: form.moviesDir,
                tvDir: form.tvDir,
                refreshMinutes: Number(form.refreshMinutes),
                minSeeders: Number(form.minSeeders),
                organizeMode: form.organizeMode,
                minFreeGB: Number(form.minFreeGB),
            });
            setForm(res.settings);
            setNotice('Settings saved.');
            await load();
        } catch (err) {
            if (onError) onError(err.message);
        } finally {
            setSaving(false);
        }
    };

    const refreshAll = async () => {
        setRefreshing(true);
        setNotice(null);
        try {
            const res = await api('POST', '/api/torrents/trending/refresh', {});
            if (res.skipped) setNotice(`Skipped: ${res.skipped}`);
            else setNotice('Popular & Trending charts refreshed.');
            await load();
        } catch (err) {
            if (onError) onError(err.message);
        } finally {
            setRefreshing(false);
        }
    };

    const runOrganize = async (mode) => {
        setOrganizing(true);
        setNotice(null);
        try {
            const res = await api('POST', '/api/torrents/staging/organize', { mode });
            setNotice(`Organized ${res.movedTotal} file(s) using ${res.mode}.`);
            await load();
        } catch (err) {
            if (onError) onError(err.message);
        } finally {
            setOrganizing(false);
        }
    };

    return (
        <div className={styles['admin']}>
            <div className={styles['admin-card']}>
                <div className={styles['admin-head']}>
                    <h3>Prowlarr Connection</h3>
                    <div className={styles['admin-head-actions']}>
                        <button type="button" className={styles['btn']} onClick={load}>Check status</button>
                        <button type="button" className={styles['btn-primary']} disabled={refreshing} onClick={refreshAll}>
                            {refreshing ? 'Refreshing charts…' : 'Refresh charts now'}
                        </button>
                    </div>
                </div>
                {status ? (
                    <div className={styles['status-line']}>
                        <span className={status.reachable ? styles['status-ok'] : styles['status-bad']}>
                            {status.reachable ? 'Connected' : (status.configured ? `Unreachable (${status.error || 'error'})` : 'Not configured')}
                        </span>
                        {status.version ? <span className={styles['muted']}>v{status.version}</span> : null}
                        <span className={styles['muted']}>{status.enabledCount || 0} / {status.indexerCount || 0} indexers enabled</span>
                        {status.disk ? (
                            <span className={status.disk.percentUsed >= 92 ? styles['badge-warn'] : styles['badge-ok']}>
                                {status.disk.freeGB} GB free on {status.disk.path} ({status.disk.percentUsed}% used)
                            </span>
                        ) : null}
                    </div>
                ) : <div className={styles['muted']}>Checking…</div>}
                {status && status.health && status.health.length > 0 ? (
                    <div className={styles['health-list']}>
                        {status.health.map((h, i) => (
                            <div key={i} className={styles['notice']}>{h.source}: {h.message}</div>
                        ))}
                    </div>
                ) : null}
                {status && status.indexers && status.indexers.length > 0 ? (
                    <div className={styles['indexer-table']}>
                        {status.indexers.map((ix) => (
                            <div key={ix.id} className={styles['indexer-row']}>
                                <span className={styles['ix-name']}>{ix.name}</span>
                                <span className={ix.enable ? styles['badge-ok'] : styles['badge-warn']}>{ix.enable ? 'enabled' : 'disabled'}</span>
                                <span className={styles['muted']}>priority {ix.priority}</span>
                                <span className={styles['muted']}>{ix.privacy}</span>
                            </div>
                        ))}
                    </div>
                ) : null}
            </div>

            <div className={styles['admin-card']}>
                <div className={styles['admin-head']}>
                    <h3>Staged Downloads ({staging ? staging.items.length : 0})</h3>
                    {staging && staging.items.length > 0 ? (
                        <div className={styles['admin-head-actions']}>
                            <button type="button" className={styles['btn']} disabled={organizing} onClick={() => runOrganize('hardlink')}>Hardlink all</button>
                            <button type="button" className={styles['btn-primary']} disabled={organizing} onClick={() => runOrganize('move')}>Move &amp; clean junk</button>
                        </div>
                    ) : null}
                </div>
                {!staging || !staging.items.length ? (
                    <div className={styles['muted']}>No finished downloads waiting in {form.stagingDir}.</div>
                ) : (
                    <div className={styles['indexer-table']}>
                        {staging.items.map((item) => (
                            <div key={item.id} className={styles['staging-item']}>
                                <div className={styles['ix-name']}>{item.title}</div>
                                <div className={styles['muted']}>
                                    {item.moves.length} file(s) to organize · {item.junk.length} junk file(s) to skip/clean
                                </div>
                            </div>
                        ))}
                    </div>
                )}
            </div>

            <form className={styles['admin-card']} onSubmit={save}>
                <h3>Folders, Organization &amp; Limits</h3>
                <p className={styles['muted']}>Finished downloads land in the staging folder first so videos and subtitles are renamed cleanly without polluting your SSD library with junk files.</p>
                {notice ? <div className={styles['row-ok']}>{notice}</div> : null}
                <div className={styles['form-grid']}>
                    <label className={styles['field']}>
                        <span>Staging folder (Transmission download-dir)</span>
                        <input value={form.stagingDir} onChange={(e) => setForm({ ...form, stagingDir: e.target.value })} />
                    </label>
                    <label className={styles['field']}>
                        <span>Movies library folder</span>
                        <input value={form.moviesDir} onChange={(e) => setForm({ ...form, moviesDir: e.target.value })} />
                    </label>
                    <label className={styles['field']}>
                        <span>TV library folder</span>
                        <input value={form.tvDir} onChange={(e) => setForm({ ...form, tvDir: e.target.value })} />
                    </label>
                    <label className={styles['field']}>
                        <span>Staged download handling</span>
                        <select value={form.organizeMode} onChange={(e) => setForm({ ...form, organizeMode: e.target.value })}>
                            <option value="preview">Preview only (manual in Admin)</option>
                            <option value="hardlink">Auto hardlink (keeps seeding)</option>
                            <option value="move">Auto move &amp; clean junk</option>
                        </select>
                    </label>
                    <label className={styles['field']}>
                        <span>Chart refresh interval (minutes)</span>
                        <input type="number" min="15" max="1440" value={form.refreshMinutes} onChange={(e) => setForm({ ...form, refreshMinutes: e.target.value })} />
                    </label>
                    <label className={styles['field']}>
                        <span>Minimum seeders for charts</span>
                        <input type="number" min="0" max="500" value={form.minSeeders} onChange={(e) => setForm({ ...form, minSeeders: e.target.value })} />
                    </label>
                    <label className={styles['field']}>
                        <span>Free disk reserve before download (GB)</span>
                        <input type="number" min="0" max="500" value={form.minFreeGB} onChange={(e) => setForm({ ...form, minFreeGB: e.target.value })} />
                    </label>
                </div>
                <div className={styles['form-actions']}>
                    <button type="submit" className={styles['btn-primary']} disabled={saving}>{saving ? 'Saving…' : 'Save settings'}</button>
                </div>
            </form>
        </div>
    );
};

AdminTorrents.propTypes = { onError: PropTypes.func };

module.exports = AdminTorrents;
