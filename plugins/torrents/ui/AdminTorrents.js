// Copyright (C) 2017-2026 HomeBot Cinema
// Admin > Torrents tab: Prowlarr health, indexer list, configurable staging/library folders, manual trending refresh.

const React = require('react');
const PropTypes = require('prop-types');
const { api } = require('stremio/common/serverApi');
const styles = require('./styles');

const AdminTorrents = ({ onError }) => {
    const [status, setStatus] = React.useState(null);
    const [form, setForm] = React.useState({
        stagingDir: '/downloads/cinema',
        moviesDir: '/Movies',
        tvDir: '/TV',
        refreshMinutes: 360,
        minSeeders: 2,
    });
    const [saving, setSaving] = React.useState(false);
    const [refreshing, setRefreshing] = React.useState(false);
    const [notice, setNotice] = React.useState(null);

    const load = React.useCallback(async () => {
        try {
            const [st, cfg] = await Promise.all([
                api('GET', '/api/torrents/status'),
                api('GET', '/api/torrents/settings'),
            ]);
            setStatus(st);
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
            });
            setForm(res.settings);
            setNotice('Settings saved.');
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
            else setNotice('Trending feeds refreshed.');
            await load();
        } catch (err) {
            if (onError) onError(err.message);
        } finally {
            setRefreshing(false);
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
                            {refreshing ? 'Refreshing feeds…' : 'Refresh trending now'}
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

            <form className={styles['admin-card']} onSubmit={save}>
                <h3>Folders &amp; Refresh</h3>
                <p className={styles['muted']}>Finished downloads are staged first so the organizer can clean up junk files and rename cleanly into your SSD library folders.</p>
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
                        <span>Trending refresh interval (minutes)</span>
                        <input type="number" min="15" max="1440" value={form.refreshMinutes} onChange={(e) => setForm({ ...form, refreshMinutes: e.target.value })} />
                    </label>
                    <label className={styles['field']}>
                        <span>Minimum seeders for trending</span>
                        <input type="number" min="0" max="500" value={form.minSeeders} onChange={(e) => setForm({ ...form, minSeeders: e.target.value })} />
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
