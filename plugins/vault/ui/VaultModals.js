// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "vault": native top-layer <dialog> modals for Media Inspector, Move to folder, and Manage Vault.

const React = require('react');
const PropTypes = require('prop-types');
const { formatBytes } = require('stremio/common/serverApi');
const {
    duration, formatTotalDuration, formatResolution, fileStatus, progressPercent,
    formatDate, formatBitrate, passcodeError,
} = require('./logic');
const V = require('./vaultState');
const Thumb = require('./Thumb');
const styles = require('./styles.less');

const ModalDialog = ({ open, onClose, title, titleId, wide = false, children }) => {
    const ref = React.useRef(null);
    const pressedOutside = React.useRef(false);

    React.useEffect(() => {
        const el = ref.current;
        if (!el) return;
        if (open && !el.open && typeof el.showModal === 'function') {
            el.showModal();
        } else if (!open && el.open && typeof el.close === 'function') {
            el.close();
        }
    }, [open]);

    React.useEffect(() => {
        const el = ref.current;
        if (!el) return undefined;
        el.setAttribute('closedby', 'any');
        const onDialogClose = () => {
            el.returnValue = '';
            onClose();
        };
        el.addEventListener('close', onDialogClose);
        return () => el.removeEventListener('close', onDialogClose);
    }, [onClose]);

    // Light dismiss fallback when closedBy is unsupported (e.g. Safari)
    const outside = (e, el) => {
        const r = el.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    const onPointerDown = (e) => {
        if (!ref.current || ('closedBy' in HTMLDialogElement.prototype)) return;
        pressedOutside.current = outside(e, ref.current);
    };
    const onPointerUp = (e) => {
        if (!ref.current || ('closedBy' in HTMLDialogElement.prototype)) return;
        if (pressedOutside.current && outside(e, ref.current)) ref.current.close();
        pressedOutside.current = false;
    };

    if (!open) return null;

    return (
        <dialog
            ref={ref}
            className={wide ? `${styles['dialog']} ${styles['dialog-wide']}` : styles['dialog']}
            aria-labelledby={titleId}
            data-gamepad-modal=""
            onPointerDown={onPointerDown}
            onPointerUp={onPointerUp}
        >
            <div className={styles['dialog-head']}>
                <h1 id={titleId} className={styles['dialog-title']}>{title}</h1>
                <button type="button" className={styles['dialog-close']} aria-label="Close" onClick={() => ref.current && ref.current.close()}>✕</button>
            </div>
            <div className={styles['dialog-body']}>
                {children}
            </div>
        </dialog>
    );
};

ModalDialog.propTypes = {
    open: PropTypes.bool.isRequired,
    onClose: PropTypes.func.isRequired,
    title: PropTypes.string.isRequired,
    titleId: PropTypes.string.isRequired,
    wide: PropTypes.bool,
    children: PropTypes.node,
};

const MediaInspectorDialog = ({ file, online, onClose, onPlay, onToggleWatched, onRename, onMove, onDelete, onUpdated }) => {
    const [info, setInfo] = React.useState(file);
    const [loading, setLoading] = React.useState(false);
    const [atSec, setAtSec] = React.useState('');
    const [thumbVer, setThumbVer] = React.useState(0);
    const [busyThumb, setBusyThumb] = React.useState(false);
    const [msg, setMsg] = React.useState('');

    React.useEffect(() => {
        setInfo(file);
        setAtSec('');
        setMsg('');
        if (!file) return undefined;
        let alive = true;
        setLoading(true);
        V.vaultApi('GET', `/api/vault/files/${file.id}/info`)
            .then((r) => { if (alive && r && r.file) { setInfo(r.file); onUpdated(r.file); } })
            .catch((e) => { if (alive && e.message !== 'vault_locked') setMsg(e.message); })
            .finally(() => { if (alive) setLoading(false); });
        return () => { alive = false; };
    }, [file, onUpdated]);

    const rethumb = async () => {
        if (!info || busyThumb) return;
        setBusyThumb(true);
        setMsg('');
        try {
            const body = atSec.trim() !== '' ? { atSec: Number(atSec) } : {};
            const r = await V.vaultApi('POST', `/api/vault/files/${info.id}/rethumb`, body);
            if (r && r.file) {
                setInfo(r.file);
                onUpdated(r.file);
            }
            if (r && r.ok) {
                setThumbVer((v) => v + 1);
                setMsg('Thumbnail updated.');
            } else {
                setMsg('Could not generate a thumbnail for this file.');
            }
        } catch (e) {
            if (e.message !== 'vault_locked') setMsg(e.message);
        } finally {
            setBusyThumb(false);
        }
    };

    if (!info) return null;
    const status = fileStatus(info);
    const statusLabel = status === 'watched' ? 'Watched' : (status === 'in_progress' ? `In progress (${progressPercent(info)}%)` : 'Unwatched');
    const resLabel = formatResolution(info.width, info.height);
    const dimLabel = info.width && info.height ? `${info.width}×${info.height}${resLabel ? ` (${resLabel})` : ''}` : '—';

    return (
        <ModalDialog open={!!file} onClose={onClose} title={info.name} titleId="vault-inspector-title" wide>
            <div className={styles['inspector']}>
                <div className={styles['inspector-media']}>
                    <div className={styles['inspector-thumb']}>
                        <Thumb id={info.id} label="▶" version={thumbVer} />
                        {info.durationMs ? <span className={styles['duration']}>{duration(info.durationMs)}</span> : null}
                    </div>
                    <div className={styles['inspector-rethumb']}>
                        <label htmlFor="vault-rethumb-sec" className={styles['field-label']}>Frame timestamp (sec, optional)</label>
                        <div className={styles['inline-row']}>
                            <input
                                id="vault-rethumb-sec"
                                className={styles['input']}
                                type="number"
                                min="0"
                                step="1"
                                placeholder="Auto (10%)"
                                value={atSec}
                                onChange={(e) => setAtSec(e.target.value)}
                            />
                            <button type="button" className={styles['btn']} disabled={!online || busyThumb} onClick={rethumb}>
                                {busyThumb ? 'Grabbing…' : 'New thumbnail'}
                            </button>
                        </div>
                    </div>
                </div>
                <div className={styles['inspector-details']}>
                    <dl className={styles['meta-grid']}>
                        <div><dt>Folder</dt><dd>{info.folder || 'Locked folder (root)'}</dd></div>
                        <div><dt>Format</dt><dd>{(info.ext || 'video').toUpperCase()} · {info.webPlayable ? 'Browser + Mac app' : 'Mac app only'}</dd></div>
                        <div><dt>Status</dt><dd>{statusLabel}</dd></div>
                        <div><dt>Play count</dt><dd>{info.playCount || 0}</dd></div>
                        <div><dt>Duration</dt><dd>{duration(info.durationMs) || '—'}</dd></div>
                        <div><dt>File size</dt><dd>{formatBytes(info.size)}</dd></div>
                        <div><dt>Resolution</dt><dd>{loading && !info.mediaProbed ? 'Probing…' : dimLabel}</dd></div>
                        <div><dt>Codecs</dt><dd>{[info.vcodec, info.acodec].filter(Boolean).join(' / ') || '—'}</dd></div>
                        <div><dt>Frame rate</dt><dd>{info.fps ? `${info.fps} fps` : '—'}</dd></div>
                        <div><dt>Bitrate</dt><dd>{formatBitrate(info.bitrate) || '—'}</dd></div>
                        <div><dt>Modified</dt><dd>{formatDate(info.mtime) || '—'}</dd></div>
                        <div><dt>Added</dt><dd>{info.addedAt ? formatDate(Date.parse(info.addedAt)) : '—'}</dd></div>
                    </dl>
                    {msg ? <div className={styles['dialog-note']} role="status">{msg}</div> : null}
                    <div className={styles['dialog-actions']}>
                        <button type="button" className={styles['btn-primary']} onClick={() => { onClose(); onPlay(info); }}>▶ Play</button>
                        <button type="button" className={styles['btn']} onClick={() => onToggleWatched(info)}>
                            {status === 'watched' ? 'Mark unwatched' : 'Mark watched'}
                        </button>
                        <button type="button" className={styles['btn']} disabled={!online} onClick={() => onRename(info)}>Rename</button>
                        <button type="button" className={styles['btn']} disabled={!online} onClick={() => onMove(info)}>Move…</button>
                        <button type="button" className={styles['btn-danger']} disabled={!online} onClick={() => { onClose(); onDelete(info); }}>Delete</button>
                    </div>
                </div>
            </div>
        </ModalDialog>
    );
};

MediaInspectorDialog.propTypes = {
    file: PropTypes.object,
    online: PropTypes.bool,
    onClose: PropTypes.func.isRequired,
    onPlay: PropTypes.func.isRequired,
    onToggleWatched: PropTypes.func.isRequired,
    onRename: PropTypes.func.isRequired,
    onMove: PropTypes.func.isRequired,
    onDelete: PropTypes.func.isRequired,
    onUpdated: PropTypes.func.isRequired,
};

const MoveFilesDialog = ({ ids, currentFolder, onClose, onMoved }) => {
    const [folders, setFolders] = React.useState([]);
    const [target, setTarget] = React.useState(currentFolder || '');
    const [newName, setNewName] = React.useState('');
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState('');

    const loadFolders = React.useCallback(() => {
        V.vaultApi('GET', '/api/vault/folders')
            .then((r) => setFolders((r && r.folders) || []))
            .catch((e) => { if (e.message !== 'vault_locked') setError(e.message); });
    }, []);

    React.useEffect(() => {
        if (!ids.length) return;
        setTarget(currentFolder || '');
        setNewName('');
        setError('');
        loadFolders();
    }, [ids, currentFolder, loadFolders]);

    const createAndSelect = async () => {
        const name = newName.trim();
        if (!name || busy) return;
        setBusy(true);
        setError('');
        try {
            const res = await V.vaultApi('POST', '/api/vault/folders', { parent: target, name });
            setNewName('');
            await loadFolders();
            if (res && res.path) setTarget(res.path);
        } catch (e) {
            if (e.message !== 'vault_locked') setError(e.message);
        } finally {
            setBusy(false);
        }
    };

    const submit = async () => {
        if (!ids.length || busy) return;
        setBusy(true);
        setError('');
        try {
            const res = await V.vaultApi('POST', '/api/vault/files/move', { ids, targetFolder: target });
            onMoved(res);
            onClose();
        } catch (e) {
            if (e.message !== 'vault_locked') setError(e.message);
        } finally {
            setBusy(false);
        }
    };

    return (
        <ModalDialog open={ids.length > 0} onClose={onClose} title={`Move ${ids.length} video${ids.length === 1 ? '' : 's'}`} titleId="vault-move-title">
            <div className={styles['move-box']}>
                <p className={styles['dialog-sub']}>Choose a destination folder inside the Locked folder:</p>
                <div className={styles['folder-picker']} role="radiogroup" aria-label="Destination folder">
                    {folders.map((f) => (
                        <label key={f.path || '__root'} className={target === f.path ? `${styles['folder-choice']} ${styles['active']}` : styles['folder-choice']}>
                            <input
                                type="radio"
                                name="vault-dest"
                                checked={target === f.path}
                                onChange={() => setTarget(f.path)}
                            />
                            <span className={styles['folder-choice-path']}>📁 {f.path || 'Locked folder (root)'}</span>
                            <span className={styles['folder-choice-count']}>{f.count}</span>
                        </label>
                    ))}
                </div>
                <div className={styles['inline-row']}>
                    <input
                        className={styles['input']}
                        type="text"
                        placeholder={target ? `New sub-folder inside ${target}…` : 'New folder at root…'}
                        value={newName}
                        onChange={(e) => setNewName(e.target.value)}
                    />
                    <button type="button" className={styles['btn']} disabled={!newName.trim() || busy} onClick={createAndSelect}>Create</button>
                </div>
                {error ? <div className={styles['error']}>{error}</div> : null}
                <div className={styles['dialog-actions']}>
                    <button type="button" className={styles['btn']} onClick={onClose}>Cancel</button>
                    <button type="button" className={styles['btn-primary']} disabled={busy} onClick={submit}>
                        {busy ? 'Moving…' : 'Move here'}
                    </button>
                </div>
            </div>
        </ModalDialog>
    );
};

MoveFilesDialog.propTypes = {
    ids: PropTypes.array.isRequired,
    currentFolder: PropTypes.string,
    onClose: PropTypes.func.isRequired,
    onMoved: PropTypes.func.isRequired,
};

const ManageVaultDialog = ({ open, onClose, onRefresh, onAutolockChanged }) => {
    const [status, setStatus] = React.useState(null);
    const [autolock, setAutolock] = React.useState(10);
    const [curPass, setCurPass] = React.useState('');
    const [newPass, setNewPass] = React.useState('');
    const [againPass, setAgainPass] = React.useState('');
    const [busy, setBusy] = React.useState(false);
    const [msg, setMsg] = React.useState('');
    const [err, setErr] = React.useState('');

    const load = React.useCallback(() => {
        V.vaultApi('GET', '/api/vault/status')
            .then((s) => {
                setStatus(s);
                if (s && s.autolockMin) setAutolock(s.autolockMin);
            })
            .catch((e) => { if (e.message !== 'vault_locked') setErr(e.message); });
    }, []);

    React.useEffect(() => {
        if (!open) return;
        setCurPass('');
        setNewPass('');
        setAgainPass('');
        setMsg('');
        setErr('');
        load();
    }, [open, load]);

    const saveAutolock = async (val) => {
        setAutolock(val);
        setErr('');
        setMsg('');
        try {
            const r = await V.vaultApi('POST', '/api/vault/settings', { autolockMin: Number(val) });
            if (r && r.autolockMin) {
                onAutolockChanged(r.autolockMin);
                setMsg(`Auto-lock updated to ${r.autolockMin} min.`);
            }
        } catch (e) {
            if (e.message !== 'vault_locked') setErr(e.message);
        }
    };

    const retryThumbs = async () => {
        setBusy(true);
        setErr('');
        setMsg('');
        try {
            const r = await V.vaultApi('POST', '/api/vault/thumbs/retry', {});
            setMsg(`Queued ${r.queued || 0} thumbnail${r.queued === 1 ? '' : 's'} for retry.`);
            load();
            onRefresh();
        } catch (e) {
            if (e.message !== 'vault_locked') setErr(e.message);
        } finally {
            setBusy(false);
        }
    };

    const changePasscode = async (e) => {
        e.preventDefault();
        setErr('');
        setMsg('');
        if (newPass !== againPass) return setErr('The two new passcodes do not match.');
        setBusy(true);
        try {
            const r = await V.vaultApi('POST', '/api/vault/setup', { currentPasscode: curPass, passcode: newPass });
            if (r && r.token) V.setToken(r.token);
            setCurPass('');
            setNewPass('');
            setAgainPass('');
            setMsg('Passcode changed.');
        } catch (ex) {
            if (ex.message !== 'vault_locked') setErr(passcodeError(ex));
        } finally {
            setBusy(false);
        }
    };

    return (
        <ModalDialog open={open} onClose={onClose} title="Manage Locked folder" titleId="vault-manage-title" wide>
            <div className={styles['manage-grid']}>
                <section className={styles['manage-section']}>
                    <h2>Library summary</h2>
                    {status ? (
                        <dl className={styles['meta-grid']}>
                            <div><dt>Videos</dt><dd>{status.files || 0}</dd></div>
                            <div><dt>Total size</dt><dd>{formatBytes(status.bytes || 0)}</dd></div>
                            <div><dt>Runtime</dt><dd>{formatTotalDuration(status.durationMs || 0) || '—'}</dd></div>
                            <div><dt>Watched</dt><dd>{status.watched || 0}</dd></div>
                            <div><dt>In progress</dt><dd>{status.inProgress || 0}</dd></div>
                            <div><dt>Failed thumbs</dt><dd>{status.failedThumbs || 0}</dd></div>
                        </dl>
                    ) : <p className={styles['dialog-sub']}>Loading…</p>}
                    <div className={styles['dialog-actions']}>
                        <button type="button" className={styles['btn']} disabled={busy} onClick={() => { V.vaultApi('POST', '/api/vault/rescan', {}).then(() => { setMsg('Rescan started.'); setTimeout(load, 1500); onRefresh(); }).catch(() => null); }}>
                            ⟳ Rescan drive
                        </button>
                        <button type="button" className={styles['btn']} disabled={busy || !(status && status.failedThumbs)} onClick={retryThumbs}>
                            Retry failed thumbnails
                        </button>
                    </div>
                </section>

                <section className={styles['manage-section']}>
                    <h2>Security &amp; auto-lock</h2>
                    <div className={styles['field-block']}>
                        <label htmlFor="vault-autolock-select" className={styles['field-label']}>Auto-lock after inactivity</label>
                        <select id="vault-autolock-select" className={styles['select']} value={autolock} onChange={(e) => saveAutolock(e.target.value)}>
                            {[1, 2, 5, 10, 15, 30, 60, 120].map((m) => (
                                <option key={m} value={m}>{m} minute{m === 1 ? '' : 's'}</option>
                            ))}
                        </select>
                    </div>
                    <form className={styles['pass-form']} onSubmit={changePasscode}>
                        <h3>Change passcode</h3>
                        <input className={styles['input']} type="password" autoComplete="off" placeholder="Current passcode" value={curPass} onChange={(e) => setCurPass(e.target.value)} required />
                        <input className={styles['input']} type="password" autoComplete="off" placeholder="New passcode (6+ chars; digits = number pad)" value={newPass} onChange={(e) => setNewPass(e.target.value)} required />
                        <input className={styles['input']} type="password" autoComplete="off" placeholder="Confirm new passcode" value={againPass} onChange={(e) => setAgainPass(e.target.value)} required />
                        <button type="submit" className={styles['btn-primary']} disabled={busy || !curPass || newPass.length < 6 || !againPass}>Update passcode</button>
                    </form>
                </section>
            </div>
            {msg ? <div className={styles['dialog-note']} role="status">{msg}</div> : null}
            {err ? <div className={styles['error']} role="alert">{err}</div> : null}
        </ModalDialog>
    );
};

ManageVaultDialog.propTypes = {
    open: PropTypes.bool.isRequired,
    onClose: PropTypes.func.isRequired,
    onRefresh: PropTypes.func.isRequired,
    onAutolockChanged: PropTypes.func.isRequired,
};

module.exports = { MediaInspectorDialog, MoveFilesDialog, ManageVaultDialog };
