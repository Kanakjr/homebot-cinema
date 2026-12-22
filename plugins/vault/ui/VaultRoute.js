// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "vault": #/vault?f=<folder>. Passcode first, then Plex/Jellyfin-style management: folders, recursive flat view,
// grid & sortable table views, multi-criteria filters, multi-select bulk actions, media inspector, shuffle play & auto-next.

const React = require('react');
const PropTypes = require('prop-types');
const { useNavigate, useLocation } = require('react-router');
const { useCore } = require('stremio/core');
const { MainNavBars } = require('stremio/components');
const PageHeader = require('stremio/components/PageHeader');
const { formatBytes } = require('stremio/common/serverApi');
const { confirmDialog, promptDialog } = require('stremio/common/dialogs');
const {
    SORT_DEFAULT_DIR, crumbs, duration, formatTotalDuration, formatResolution,
    fileStatus, progressPercent, canPlayHere, formatDate, shuffleList,
    buildQueueItems, countActiveFilters, buildBrowseParams,
} = require('./logic');
const V = require('./vaultState');
const Passcode = require('./Passcode');
const Thumb = require('./Thumb');
const { MediaInspectorDialog, MoveFilesDialog, ManageVaultDialog } = require('./VaultModals');
const styles = require('./styles.less');

const PAGE = 200;

const VaultBrowser = ({ folder, autolockMin, onAutolockChanged }) => {
    const navigate = useNavigate();
    const core = useCore();
    const desktop = V.isDesktopApp();

    const [prefs, setPrefs] = React.useState(V.getPrefs);
    const [data, setData] = React.useState(null);
    const [error, setError] = React.useState('');
    const [query, setQuery] = React.useState('');
    const [q, setQ] = React.useState('');
    const [limit, setLimit] = React.useState(PAGE);
    const [filtersOpen, setFiltersOpen] = React.useState(() => countActiveFilters(V.getPrefs()) > 0);
    const [selectMode, setSelectMode] = React.useState(false);
    const [selected, setSelected] = React.useState(() => new Set());
    const [inspectFile, setInspectFile] = React.useState(null);
    const [moveIds, setMoveIds] = React.useState([]);
    const [manageOpen, setManageOpen] = React.useState(false);
    const [statusMsg, setStatusMsg] = React.useState('');
    const [openMenu, setOpenMenu] = React.useState(null);

    React.useEffect(() => {
        if (!openMenu) return undefined;
        const onPointerDown = (e) => {
            if (e.target && typeof e.target.closest === 'function' && e.target.closest('[data-vault-menu]')) return;
            setOpenMenu(null);
        };
        const onKey = (e) => { if (e.key === 'Escape') setOpenMenu(null); };
        document.addEventListener('pointerdown', onPointerDown, true);
        document.addEventListener('keydown', onKey);
        return () => {
            document.removeEventListener('pointerdown', onPointerDown, true);
            document.removeEventListener('keydown', onKey);
        };
    }, [openMenu]);

    const patchPrefs = React.useCallback((patch) => {
        setPrefs(V.updatePrefs(patch));
    }, []);

    React.useEffect(() => {
        const t = setTimeout(() => setQ(query.trim()), 250);
        return () => clearTimeout(t);
    }, [query]);

    React.useEffect(() => {
        setLimit(PAGE);
        setSelected(new Set());
        setOpenMenu(null);
    }, [folder, q, prefs.recursive, prefs.scope, prefs.sort, prefs.dir, prefs.status, prefs.playable, prefs.ext, prefs.duration, prefs.resolution]);

    const load = React.useCallback(async () => {
        try {
            const p = buildBrowseParams(folder, q, prefs, limit);
            setData(await V.vaultApi('GET', `/api/vault/browse?${p}`));
            setError('');
        } catch (e) {
            if (e.message !== 'vault_locked') setError(e.message);
        }
    }, [folder, q, prefs, limit]);
    React.useEffect(() => { load(); }, [load]);

    // auto-lock on this screen after a while without input (the server locks idle sessions too)
    React.useEffect(() => {
        const onInput = () => V.touch();
        const evs = ['keydown', 'pointerdown', 'wheel', 'touchstart'];
        evs.forEach((ev) => window.addEventListener(ev, onInput, { passive: true }));
        const t = setInterval(() => { if (V.idleFor() > autolockMin * 60 * 1000) V.lock(); }, 15000);
        return () => {
            evs.forEach((ev) => window.removeEventListener(ev, onInput));
            clearInterval(t);
        };
    }, [autolockMin]);

    const openFolder = (p) => {
        setSelectMode(false);
        setSelected(new Set());
        navigate(p ? `/vault?f=${encodeURIComponent(p)}` : '/vault');
    };

    const files = React.useMemo(() => (data ? data.files : []), [data]);
    const folders = React.useMemo(() => (data ? data.folders : []), [data]);

    const playSingle = async (file) => {
        try {
            if (!canPlayHere({ webPlayable: file.webPlayable, desktop })) {
                setError('This video’s format plays in the Mac app, not in a browser.');
                return;
            }
            const queueItems = buildQueueItems(files, { desktop });
            const idx = queueItems.findIndex((f) => f.id === file.id);
            V.setQueue({
                items: idx >= 0 ? queueItems : [file],
                index: idx >= 0 ? idx : 0,
                shuffle: false,
                autoNext: prefs.autoNext,
            });
            const r = await V.playVaultFile(core, navigate, file);
            if (!r.ok && r.reason === 'not_web_playable') {
                setError('This video’s format plays in the Mac app, not in a browser.');
            }
        } catch (e) {
            if (e.message !== 'vault_locked') setError(e.message);
        }
    };

    const startQueue = async ({ shuffle = false, customFiles = null } = {}) => {
        try {
            let source = customFiles;
            if (!source) {
                const p = buildBrowseParams(folder, q, prefs, 5000);
                if (shuffle) p.set('shuffle', '1');
                const res = await V.vaultApi('GET', `/api/vault/queue?${p}`);
                source = (res && res.items) || [];
            } else if (shuffle) {
                source = shuffleList(source);
            }
            const playable = buildQueueItems(source, { desktop });
            if (!playable.length) {
                setError(source.length ? 'None of the matching videos can play in a browser (use the Mac app).' : 'No videos to play here.');
                return;
            }
            V.setQueue({ items: playable, index: 0, shuffle, autoNext: prefs.autoNext });
            await V.playVaultFile(core, navigate, playable[0]);
        } catch (e) {
            if (e.message !== 'vault_locked') setError(e.message);
        }
    };

    const removeSingle = async (file) => {
        const ok = await confirmDialog({ title: `Delete "${file.name}"?`, message: 'It is deleted from the drive. This cannot be undone.', confirmLabel: 'Delete', danger: true });
        if (!ok) return;
        try {
            await V.vaultApi('DELETE', `/api/vault/files/${file.id}`);
            setStatusMsg(`Deleted ${file.name}.`);
            load();
        } catch (e) {
            if (e.message !== 'vault_locked') setError(e.message);
        }
    };

    const renameSingle = async (file) => {
        const nextName = await promptDialog({ title: 'Rename video', label: 'File name', initial: file.name, confirmLabel: 'Rename' });
        if (!nextName || nextName.trim() === file.name) return;
        try {
            const res = await V.vaultApi('PATCH', `/api/vault/files/${file.id}`, { name: nextName.trim() });
            if (res && res.file && inspectFile && inspectFile.id === file.id) setInspectFile(res.file);
            setStatusMsg('Video renamed.');
            load();
        } catch (e) {
            if (e.message !== 'vault_locked') setError(e.message);
        }
    };

    const toggleWatched = async (file) => {
        const nextWatched = fileStatus(file) !== 'watched';
        try {
            await V.vaultApi('POST', '/api/vault/files/watched', { ids: [file.id], watched: nextWatched });
            if (inspectFile && inspectFile.id === file.id) {
                setInspectFile({ ...inspectFile, watched: nextWatched, positionMs: 0 });
            }
            setStatusMsg(nextWatched ? 'Marked watched.' : 'Marked unwatched.');
            load();
        } catch (e) {
            if (e.message !== 'vault_locked') setError(e.message);
        }
    };

    const createFolder = async () => {
        const name = await promptDialog({ title: 'New folder', label: 'Folder name', placeholder: 'e.g. Trips 2026', confirmLabel: 'Create' });
        if (!name || !name.trim()) return;
        try {
            await V.vaultApi('POST', '/api/vault/folders', { parent: folder, name: name.trim() });
            setStatusMsg(`Created folder ${name.trim()}.`);
            load();
        } catch (e) {
            if (e.message !== 'vault_locked') setError(e.message);
        }
    };

    const renameFolder = async (f) => {
        const name = await promptDialog({ title: 'Rename folder', label: 'Folder name', initial: f.name, confirmLabel: 'Rename' });
        if (!name || name.trim() === f.name) return;
        try {
            await V.vaultApi('PATCH', '/api/vault/folders', { folder: f.path, name: name.trim() });
            setStatusMsg(`Renamed folder to ${name.trim()}.`);
            load();
        } catch (e) {
            if (e.message !== 'vault_locked') setError(e.message);
        }
    };

    const deleteFolder = async (f) => {
        const ok = await confirmDialog({ title: `Delete empty folder "${f.name}"?`, message: 'Only empty folders can be removed here.', confirmLabel: 'Delete', danger: true });
        if (!ok) return;
        try {
            await V.vaultApi('DELETE', `/api/vault/folders?folder=${encodeURIComponent(f.path)}`);
            setStatusMsg(`Deleted folder ${f.name}.`);
            load();
        } catch (e) {
            if (e.message !== 'vault_locked') {
                setError(e.message === 'folder_not_empty' ? `Folder "${f.name}" is not empty. Move or delete its videos first.` : e.message);
            }
        }
    };

    const toggleSelectId = (id) => {
        setSelected((prev) => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
        });
    };

    const bulkMarkWatched = async (watched) => {
        const ids = [...selected];
        if (!ids.length) return;
        try {
            await V.vaultApi('POST', '/api/vault/files/watched', { ids, watched });
            setStatusMsg(`Updated ${ids.length} video${ids.length === 1 ? '' : 's'}.`);
            setSelected(new Set());
            load();
        } catch (e) {
            if (e.message !== 'vault_locked') setError(e.message);
        }
    };

    const bulkDelete = async () => {
        const ids = [...selected];
        if (!ids.length) return;
        const ok = await confirmDialog({
            title: `Delete ${ids.length} video${ids.length === 1 ? '' : 's'}?`,
            message: 'They are permanently deleted from the drive. This cannot be undone.',
            confirmLabel: `Delete ${ids.length}`,
            danger: true,
        });
        if (!ok) return;
        try {
            const r = await V.vaultApi('POST', '/api/vault/files/delete', { ids });
            setStatusMsg(`Deleted ${r.deleted || 0} video${r.deleted === 1 ? '' : 's'}.`);
            setSelected(new Set());
            setSelectMode(false);
            load();
        } catch (e) {
            if (e.message !== 'vault_locked') setError(e.message);
        }
    };

    const changeSort = (col) => {
        if (prefs.sort === col && col !== 'random') {
            const nextDir = prefs.dir === 'asc' ? 'desc' : 'asc';
            patchPrefs({ dir: nextDir });
            setStatusMsg(`Sorted by ${col}, ${nextDir === 'asc' ? 'ascending' : 'descending'}.`);
        } else {
            const nextDir = SORT_DEFAULT_DIR[col] || 'desc';
            patchPrefs({ sort: col, dir: nextDir });
            setStatusMsg(`Sorted by ${col}.`);
        }
    };

    const clearFilters = () => {
        patchPrefs({ status: 'all', playable: 'all', ext: '', duration: 'all', resolution: 'all' });
        setStatusMsg('Filters cleared.');
    };

    const rescan = async () => {
        try {
            await V.vaultApi('POST', '/api/vault/rescan', {});
            setStatusMsg('Rescan started.');
            setTimeout(load, 1500);
        } catch (e) {
            if (e.message !== 'vault_locked') setError(e.message);
        }
    };

    const pathCrumbs = crumbs(folder);
    const parentCrumb = pathCrumbs.length > 1 ? pathCrumbs[pathCrumbs.length - 2] : null;
    const showStickyNav = Boolean(parentCrumb || q || prefs.recursive);
    const goBack = () => {
        setQuery('');
        patchPrefs({ recursive: false });
        if (parentCrumb) openFolder(parentCrumb.path);
    };
    const title = q ? `Search: ${q}` : (prefs.recursive ? `${pathCrumbs[pathCrumbs.length - 1].name} · All videos` : pathCrumbs[pathCrumbs.length - 1].name);
    const totalCount = data ? (data.total ?? files.length) : 0;
    const activeFilterCount = countActiveFilters(prefs);
    const subtitleParts = [];
    if (data) {
        if (folders.length) subtitleParts.push(`${folders.length} folder${folders.length === 1 ? '' : 's'}`);
        subtitleParts.push(`${totalCount} video${totalCount === 1 ? '' : 's'}`);
        if (data.totalBytes) subtitleParts.push(formatBytes(data.totalBytes));
        const dur = formatTotalDuration(data.totalDurationMs);
        if (dur) subtitleParts.push(dur);
    }

    const selectedFiles = files.filter((f) => selected.has(f.id));
    const allSelected = files.length > 0 && selected.size === files.length;

    const sortTh = (col, label) => {
        const active = prefs.sort === col;
        const ariaSort = active ? (prefs.dir === 'asc' ? 'ascending' : 'descending') : undefined;
        return (
            <th scope="col" aria-sort={ariaSort}>
                <button type="button" className={styles['th-btn']} aria-description="Sortable" onClick={() => changeSort(col)}>
                    <span>{label}</span>
                    <span className={styles['sort-arrow']} aria-hidden="true">{active ? (prefs.dir === 'asc' ? '▲' : '▼') : ''}</span>
                </button>
            </th>
        );
    };

    const crumbsNav = (
        <nav className={styles['crumbs']} aria-label="Folder">
            {pathCrumbs.map((c, i) => (
                <React.Fragment key={c.path || '__root'}>
                    {i ? <span className={styles['crumb-sep']} aria-hidden="true">/</span> : null}
                    <button type="button" className={styles['crumb']} disabled={i === pathCrumbs.length - 1 && !q && !prefs.recursive} onClick={() => { setQuery(''); patchPrefs({ recursive: false }); openFolder(c.path); }}>{c.name}</button>
                </React.Fragment>
            ))}
        </nav>
    );

    return (
        <div className={styles['page']}>
            {showStickyNav ? (
                <div className={styles['sticky-nav']} role="navigation" aria-label="Folder navigation">
                    <button type="button" className={styles['back-btn']} onClick={goBack}>
                        ← {parentCrumb ? 'Back' : 'Clear'}
                    </button>
                    {crumbsNav}
                </div>
            ) : null}

            <PageHeader
                eyebrow="Locked folder"
                title={title}
                subtitle={data ? subtitleParts.join(' · ') : 'Loading…'}
                actions={
                    <>
                        <button type="button" className={styles['btn-primary']} disabled={!totalCount} onClick={() => startQueue({ shuffle: false })}>▶ Play all</button>
                        <button type="button" className={styles['btn']} disabled={!totalCount} onClick={() => startQueue({ shuffle: true })}>🔀 Shuffle</button>
                        <button type="button" className={styles['btn']} onClick={createFolder}>＋ Folder</button>
                        <button type="button" className={styles['btn']} onClick={rescan}>⟳ Rescan</button>
                        <button type="button" className={styles['btn']} onClick={() => setManageOpen(true)}>⚙ Manage</button>
                        <button type="button" className={styles['btn-lock']} onClick={() => V.lock()}>🔒 Lock</button>
                    </>
                }
            />

            <div className={styles['toolbar']} role="toolbar" aria-label="Library controls">
                {!showStickyNav ? crumbsNav : null}

                <div className={styles['search-group']} role="group" aria-label="Search">
                    <input
                        className={styles['search']}
                        aria-label="Search videos"
                        placeholder={prefs.scope === 'folder' && folder ? `Search in ${pathCrumbs[pathCrumbs.length - 1].name}…` : 'Search every video…'}
                        value={query}
                        onChange={(e) => setQuery(e.target.value)}
                    />
                    {folder ? (
                        <button
                            type="button"
                            className={styles['pill-btn']}
                            aria-pressed={prefs.scope === 'folder'}
                            title="Limit search to current folder and subfolders"
                            onClick={() => patchPrefs({ scope: prefs.scope === 'folder' ? 'all' : 'folder' })}
                        >
                            {prefs.scope === 'folder' ? 'This folder' : 'All vault'}
                        </button>
                    ) : null}
                </div>

                <div className={styles['control-group']} role="group" aria-label="View and sorting">
                    <button
                        type="button"
                        className={styles['pill-btn']}
                        aria-pressed={prefs.recursive}
                        title="Show all videos across sub-folders in one flat list"
                        onClick={() => patchPrefs({ recursive: !prefs.recursive })}
                    >
                        All videos
                    </button>

                    <div className={styles['segmented']} role="group" aria-label="Layout">
                        <button type="button" aria-pressed={prefs.view === 'grid'} aria-label="Grid view" title="Grid view" onClick={() => patchPrefs({ view: 'grid' })}>▦</button>
                        <button type="button" aria-pressed={prefs.view === 'list'} aria-label="List view" title="List view" onClick={() => patchPrefs({ view: 'list' })}>☰</button>
                    </div>

                    <select
                        className={styles['select']}
                        aria-label="Sort by"
                        value={prefs.sort}
                        onChange={(e) => {
                            const s = e.target.value;
                            patchPrefs({ sort: s, dir: SORT_DEFAULT_DIR[s] || 'desc' });
                            setStatusMsg(`Sorted by ${s}.`);
                        }}
                    >
                        <option value="date">Date modified</option>
                        <option value="added">Date added</option>
                        <option value="watched">Recently watched</option>
                        <option value="name">Name</option>
                        <option value="size">File size</option>
                        <option value="length">Duration</option>
                        <option value="count">Folder videos</option>
                        <option value="random">Random</option>
                    </select>

                    {prefs.sort !== 'random' ? (
                        <button
                            type="button"
                            className={styles['icon-btn']}
                            aria-label={`Sort direction: ${prefs.dir === 'asc' ? 'Ascending' : 'Descending'}`}
                            title={prefs.dir === 'asc' ? 'Ascending (click to reverse)' : 'Descending (click to reverse)'}
                            onClick={() => patchPrefs({ dir: prefs.dir === 'asc' ? 'desc' : 'asc' })}
                        >
                            {prefs.dir === 'asc' ? '↑' : '↓'}
                        </button>
                    ) : null}

                    <button
                        type="button"
                        className={styles['pill-btn']}
                        aria-expanded={filtersOpen}
                        aria-pressed={activeFilterCount > 0}
                        onClick={() => setFiltersOpen((o) => !o)}
                    >
                        Filters{activeFilterCount ? ` (${activeFilterCount})` : ''}
                    </button>

                    <button
                        type="button"
                        className={styles['pill-btn']}
                        aria-pressed={selectMode || selected.size > 0}
                        onClick={() => {
                            const next = !selectMode;
                            setSelectMode(next);
                            if (!next) setSelected(new Set());
                        }}
                    >
                        {selectMode || selected.size ? `Done (${selected.size})` : 'Select'}
                    </button>
                </div>
            </div>

            {filtersOpen ? (
                <div className={styles['filter-bar']} aria-label="Library filters">
                    <div className={styles['filter-group']}>
                        <span className={styles['filter-label']}>Status</span>
                        <div className={styles['chips']}>
                            {[['all', 'All'], ['unwatched', 'Unwatched'], ['in_progress', 'In progress'], ['watched', 'Watched']].map(([v, label]) => (
                                <button key={v} type="button" className={styles['chip']} aria-pressed={prefs.status === v} onClick={() => patchPrefs({ status: v })}>{label}</button>
                            ))}
                        </div>
                    </div>
                    <div className={styles['filter-group']}>
                        <span className={styles['filter-label']}>Playback</span>
                        <div className={styles['chips']}>
                            {[['all', 'All'], ['web', 'Browser'], ['desktop', 'Mac app only']].map(([v, label]) => (
                                <button key={v} type="button" className={styles['chip']} aria-pressed={prefs.playable === v} onClick={() => patchPrefs({ playable: v })}>{label}</button>
                            ))}
                        </div>
                    </div>
                    <div className={styles['filter-group']}>
                        <span className={styles['filter-label']}>Length</span>
                        <select className={styles['select-sm']} aria-label="Filter by duration" value={prefs.duration} onChange={(e) => patchPrefs({ duration: e.target.value })}>
                            <option value="all">Any length</option>
                            <option value="short">Short (&lt; 5 min)</option>
                            <option value="medium">Medium (5–30 min)</option>
                            <option value="long">Long (&gt; 30 min)</option>
                            <option value="unknown">Unknown length</option>
                        </select>
                    </div>
                    <div className={styles['filter-group']}>
                        <span className={styles['filter-label']}>Quality</span>
                        <select className={styles['select-sm']} aria-label="Filter by resolution" value={prefs.resolution} onChange={(e) => patchPrefs({ resolution: e.target.value })}>
                            <option value="all">Any resolution</option>
                            <option value="4k">4K (2160p+)</option>
                            <option value="hd">HD (720p–1440p)</option>
                            <option value="sd">SD (&lt; 720p)</option>
                        </select>
                    </div>
                    {(data && data.extensions && data.extensions.length > 1) || prefs.ext ? (
                        <div className={styles['filter-group']}>
                            <span className={styles['filter-label']}>Format</span>
                            <select className={styles['select-sm']} aria-label="Filter by format" value={prefs.ext} onChange={(e) => patchPrefs({ ext: e.target.value })}>
                                <option value="">All formats</option>
                                {(data?.extensions || []).map((ext) => (
                                    <option key={ext} value={ext}>.{ext}</option>
                                ))}
                            </select>
                        </div>
                    ) : null}
                    <label className={styles['autonext-check']}>
                        <input
                            type="checkbox"
                            checked={prefs.autoNext}
                            onChange={(e) => patchPrefs({ autoNext: e.target.checked })}
                        />
                        <span>Auto-next</span>
                    </label>
                    {activeFilterCount ? (
                        <button type="button" className={styles['link-btn']} onClick={clearFilters}>Clear filters</button>
                    ) : null}
                </div>
            ) : null}

            {(selectMode || selected.size > 0) ? (
                <div className={styles['bulk-bar']} role="region" aria-label="Bulk actions">
                    <span className={styles['bulk-count']}>{selected.size} selected</span>
                    <button type="button" className={styles['btn-sm']} onClick={() => setSelected(allSelected ? new Set() : new Set(files.map((f) => f.id)))}>
                        {allSelected ? 'Deselect all' : `Select all (${files.length})`}
                    </button>
                    <button type="button" className={styles['btn-sm']} disabled={!selected.size} onClick={() => startQueue({ shuffle: false, customFiles: selectedFiles })}>▶ Play</button>
                    <button type="button" className={styles['btn-sm']} disabled={!selected.size} onClick={() => startQueue({ shuffle: true, customFiles: selectedFiles })}>🔀 Shuffle</button>
                    <button type="button" className={styles['btn-sm']} disabled={!selected.size} onClick={() => bulkMarkWatched(true)}>✓ Watched</button>
                    <button type="button" className={styles['btn-sm']} disabled={!selected.size} onClick={() => bulkMarkWatched(false)}>○ Unwatched</button>
                    <button type="button" className={styles['btn-sm']} disabled={!selected.size} onClick={() => setMoveIds([...selected])}>📁 Move…</button>
                    <button type="button" className={styles['btn-sm-danger']} disabled={!selected.size} onClick={bulkDelete}>🗑 Delete</button>
                </div>
            ) : null}

            <p role="status" className={styles['sr-only']}>{statusMsg}</p>

            {data && !data.online ? <div className={styles['notice']}>The drive is not connected right now: you can browse, but videos will not play or move.</div> : null}
            {error ? <div className={styles['error']} role="alert">{error}</div> : null}

            {folders.length ? (
                <div className={styles['folders']}>
                    {folders.map((f) => (
                        <div
                            key={f.path}
                            className={openMenu === `folder:${f.path}` ? `${styles['folder-card']} ${styles['menu-open']}` : styles['folder-card']}
                            onContextMenu={(e) => {
                                e.preventDefault();
                                setOpenMenu(`folder:${f.path}`);
                            }}
                        >
                            <button type="button" className={styles['folder']} onClick={() => openFolder(f.path)}>
                                <div className={styles['thumb']}>
                                    <Thumb id={f.coverId} label="📁" />
                                    <span className={styles['folder-badge']}>📁 {f.count}</span>
                                    {f.unwatched > 0 ? <span className={styles['unwatched-badge']}>{f.unwatched} new</span> : null}
                                </div>
                                <div className={styles['name']}>{f.name}</div>
                                <div className={styles['meta']}>{[f.bytes ? formatBytes(f.bytes) : null, f.count === 0 ? 'Empty folder' : null].filter(Boolean).join(' · ')}</div>
                            </button>
                            <div className={styles['menu-anchor']} data-vault-menu="1">
                                <button
                                    type="button"
                                    className={styles['card-menu-btn']}
                                    aria-label={`More actions for folder ${f.name}`}
                                    aria-expanded={openMenu === `folder:${f.path}`}
                                    onClick={(e) => {
                                        e.preventDefault();
                                        e.stopPropagation();
                                        setOpenMenu((m) => (m === `folder:${f.path}` ? null : `folder:${f.path}`));
                                    }}
                                >
                                    ⋯
                                </button>
                                {openMenu === `folder:${f.path}` ? (
                                    <div className={styles['card-menu']} role="menu">
                                        <button type="button" role="menuitem" onClick={() => { setOpenMenu(null); renameFolder(f); }}>Rename folder</button>
                                        {f.count === 0 ? (
                                            <button type="button" role="menuitem" className={styles['danger-item']} onClick={() => { setOpenMenu(null); deleteFolder(f); }}>Delete empty folder</button>
                                        ) : null}
                                    </div>
                                ) : null}
                            </div>
                        </div>
                    ))}
                </div>
            ) : null}

            {prefs.view === 'list' && files.length ? (
                <div tabIndex={0} role="region" aria-labelledby="vault-table-caption" className={styles['table-wrap']}>
                    <table className={styles['table']}>
                        <caption id="vault-table-caption" className={styles['sr-only']}>Locked folder videos</caption>
                        <thead>
                            <tr>
                                <th scope="col" className={styles['col-check']}>
                                    <input
                                        type="checkbox"
                                        aria-label="Select all videos"
                                        checked={allSelected}
                                        onChange={() => setSelected(allSelected ? new Set() : new Set(files.map((f) => f.id)))}
                                    />
                                </th>
                                {sortTh('name', 'Name')}
                                {(q || prefs.recursive) ? <th scope="col">Folder</th> : null}
                                <th scope="col">Specs</th>
                                {sortTh('length', 'Duration')}
                                {sortTh('size', 'Size')}
                                {sortTh('date', 'Modified')}
                                {sortTh('watched', 'Status')}
                                <th scope="col">Actions</th>
                            </tr>
                        </thead>
                        <tbody>
                            {files.map((f) => {
                                const st = fileStatus(f);
                                const resTag = formatResolution(f.width, f.height);
                                const checked = selected.has(f.id);
                                return (
                                    <tr key={f.id} className={checked ? styles['row-selected'] : undefined}>
                                        <td className={styles['col-check']}>
                                            <input type="checkbox" aria-label={`Select ${f.name}`} checked={checked} onChange={() => toggleSelectId(f.id)} />
                                        </td>
                                        <th scope="row" className={styles['col-name']}>
                                            <button type="button" className={styles['row-play']} onClick={() => playSingle(f)}>
                                                <span className={styles['row-thumb']}><Thumb id={f.id} label="▶" /></span>
                                                <span className={styles['row-title']}>{f.name}</span>
                                            </button>
                                        </th>
                                        {(q || prefs.recursive) ? <td className={styles['col-muted']}>{f.folder || 'Root'}</td> : null}
                                        <td className={styles['col-muted']}>
                                            {[f.ext.toUpperCase(), resTag, !f.webPlayable && !desktop ? 'Mac app' : null].filter(Boolean).join(' · ')}
                                        </td>
                                        <td>{duration(f.durationMs) || '—'}</td>
                                        <td>{formatBytes(f.size)}</td>
                                        <td className={styles['col-muted']}>{formatDate(f.mtime)}</td>
                                        <td>
                                            {st === 'watched' ? <span className={styles['badge-ok']}>✓ Watched</span>
                                                : st === 'in_progress' ? <span className={styles['badge-prog']}>{progressPercent(f)}%</span>
                                                    : <span className={styles['col-muted']}>Unwatched</span>}
                                        </td>
                                        <td className={styles['col-actions']}>
                                            <div className={styles['row-menu-anchor']} data-vault-menu="1">
                                                <button
                                                    type="button"
                                                    className={styles['mini-btn']}
                                                    aria-label={`More actions for ${f.name}`}
                                                    aria-expanded={openMenu === `row:${f.id}`}
                                                    onClick={(e) => {
                                                        e.preventDefault();
                                                        e.stopPropagation();
                                                        setOpenMenu((m) => (m === `row:${f.id}` ? null : `row:${f.id}`));
                                                    }}
                                                >
                                                    ⋯
                                                </button>
                                                {openMenu === `row:${f.id}` ? (
                                                    <div className={styles['card-menu']} role="menu">
                                                        <button type="button" role="menuitem" onClick={() => { setOpenMenu(null); setInspectFile(f); }}>Info & thumbnail</button>
                                                        <button type="button" role="menuitem" onClick={() => { setOpenMenu(null); toggleWatched(f); }}>{st === 'watched' ? 'Mark unwatched' : 'Mark watched'}</button>
                                                        <button type="button" role="menuitem" onClick={() => { setOpenMenu(null); renameSingle(f); }}>Rename</button>
                                                        <button type="button" role="menuitem" onClick={() => { setOpenMenu(null); setMoveIds([f.id]); }}>Move to folder</button>
                                                        <button type="button" role="menuitem" className={styles['danger-item']} onClick={() => { setOpenMenu(null); removeSingle(f); }}>Delete</button>
                                                    </div>
                                                ) : null}
                                            </div>
                                        </td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                </div>
            ) : (
                <div className={styles['videos']}>
                    {files.map((f) => {
                        const st = fileStatus(f);
                        const resTag = formatResolution(f.width, f.height);
                        const checked = selected.has(f.id);
                        return (
                            <div
                                key={f.id}
                                className={[
                                    styles['video'],
                                    checked ? styles['video-selected'] : '',
                                    openMenu === `file:${f.id}` ? styles['menu-open'] : '',
                                ].filter(Boolean).join(' ')}
                                onContextMenu={(e) => {
                                    e.preventDefault();
                                    setOpenMenu(`file:${f.id}`);
                                }}
                            >
                                <label className={selectMode || checked ? `${styles['check-wrap']} ${styles['always']}` : styles['check-wrap']}>
                                    <input
                                        type="checkbox"
                                        aria-label={`Select ${f.name}`}
                                        checked={checked}
                                        onChange={() => toggleSelectId(f.id)}
                                    />
                                </label>
                                <button
                                    type="button"
                                    className={styles['video-open']}
                                    onClick={() => (selectMode ? toggleSelectId(f.id) : playSingle(f))}
                                    title={f.name}
                                >
                                    <div className={styles['thumb']}>
                                        <Thumb id={f.id} label="▶" />
                                        {resTag ? <span className={styles['res-badge']}>{resTag}</span> : null}
                                        {!f.webPlayable && !desktop ? <span className={styles['mac-badge']}>Mac</span> : null}
                                        {st === 'watched' ? <span className={styles['watched-badge']} title="Watched">✓</span> : null}
                                        {f.durationMs ? <span className={styles['duration']}>{duration(f.durationMs)}</span> : null}
                                        {f.positionMs && f.durationMs ? <span className={styles['resume']} style={{ width: `${progressPercent(f)}%` }} /> : null}
                                    </div>
                                    <div className={styles['name']}>{f.name}</div>
                                    <div className={styles['meta']}>{[(q || prefs.recursive) ? f.folder : null, formatDate(f.mtime), formatBytes(f.size)].filter(Boolean).join(' · ')}</div>
                                </button>
                                <div className={styles['menu-anchor']} data-vault-menu="1">
                                    <button
                                        type="button"
                                        className={styles['card-menu-btn']}
                                        aria-label={`More actions for ${f.name}`}
                                        aria-expanded={openMenu === `file:${f.id}`}
                                        onClick={(e) => {
                                            e.preventDefault();
                                            e.stopPropagation();
                                            setOpenMenu((m) => (m === `file:${f.id}` ? null : `file:${f.id}`));
                                        }}
                                    >
                                        ⋯
                                    </button>
                                    {openMenu === `file:${f.id}` ? (
                                        <div className={styles['card-menu']} role="menu">
                                            <button type="button" role="menuitem" onClick={() => { setOpenMenu(null); setInspectFile(f); }}>Info & thumbnail</button>
                                            <button type="button" role="menuitem" onClick={() => { setOpenMenu(null); toggleWatched(f); }}>{st === 'watched' ? 'Mark unwatched' : 'Mark watched'}</button>
                                            <button type="button" role="menuitem" onClick={() => { setOpenMenu(null); toggleSelectId(f.id); }}>{checked ? 'Deselect' : 'Select'}</button>
                                            <button type="button" role="menuitem" onClick={() => { setOpenMenu(null); renameSingle(f); }}>Rename</button>
                                            <button type="button" role="menuitem" onClick={() => { setOpenMenu(null); setMoveIds([f.id]); }}>Move to folder</button>
                                            <button type="button" role="menuitem" className={styles['danger-item']} onClick={() => { setOpenMenu(null); removeSingle(f); }}>Delete</button>
                                        </div>
                                    ) : null}
                                </div>
                            </div>
                        );
                    })}
                </div>
            )}

            {data && files.length < totalCount ? (
                <button type="button" className={styles['btn']} onClick={() => setLimit((l) => l + PAGE)}>
                    Show more ({files.length} of {totalCount})
                </button>
            ) : null}

            {data && !folders.length && !files.length ? (
                <div className={styles['empty']}>
                    {q || activeFilterCount ? 'No videos match your search or filters.' : 'Nothing here yet.'}
                </div>
            ) : null}

            <MediaInspectorDialog
                file={inspectFile}
                online={data ? data.online : true}
                onClose={() => setInspectFile(null)}
                onPlay={playSingle}
                onToggleWatched={toggleWatched}
                onRename={renameSingle}
                onMove={(f) => { setInspectFile(null); setMoveIds([f.id]); }}
                onDelete={removeSingle}
                onUpdated={(updated) => setData((prev) => (prev ? { ...prev, files: prev.files.map((x) => (x.id === updated.id ? updated : x)) } : prev))}
            />
            <MoveFilesDialog
                ids={moveIds}
                currentFolder={folder}
                onClose={() => setMoveIds([])}
                onMoved={(r) => {
                    setSelected(new Set());
                    setSelectMode(false);
                    setStatusMsg(`Moved ${r.moved || 0} video${r.moved === 1 ? '' : 's'}.`);
                    load();
                }}
            />
            <ManageVaultDialog
                open={manageOpen}
                onClose={() => setManageOpen(false)}
                onRefresh={load}
                onAutolockChanged={onAutolockChanged}
            />
        </div>
    );
};
VaultBrowser.propTypes = { folder: PropTypes.string, autolockMin: PropTypes.number, onAutolockChanged: PropTypes.func };

const VaultRoute = () => {
    const location = useLocation();
    const folder = new URLSearchParams(location.search || '').get('f') || '';
    const [token, setTokenState] = React.useState(V.getToken());
    const [status, setStatus] = React.useState(null);
    const [error, setError] = React.useState('');
    const scrollRef = React.useRef(null);

    React.useEffect(() => {
        if (scrollRef.current) scrollRef.current.scrollTop = 0;
    }, [folder]);

    React.useEffect(() => V.subscribe(setTokenState), []);
    const loadStatus = React.useCallback(() => {
        V.vaultApi('GET', '/api/vault/status')
            .then((s) => {
                setStatus(s);
                if (!s.unlocked && V.getToken()) V.setToken(null);
            })
            .catch((e) => setError(e.message === 'admin_only' ? 'Only the admin on the main profile can open the Locked folder.' : e.message));
    }, []);
    React.useEffect(() => { loadStatus(); }, [loadStatus, token]);

    return (
        <MainNavBars className={styles['route']} route={'server'}>
            <div ref={scrollRef} className={styles['scroll']}>
                {error ? <div className={styles['page']}><div className={styles['error']}>{error}</div></div> : null}
                {!error && status && !token ? <Passcode status={status} onDone={loadStatus} /> : null}
                {!error && status && token ? (
                    <VaultBrowser
                        folder={folder}
                        autolockMin={status.autolockMin || 10}
                        onAutolockChanged={(m) => setStatus((s) => (s ? { ...s, autolockMin: m } : s))}
                    />
                ) : null}
                {!error && !status ? <div className={styles['page']}><div className={styles['empty']}>Loading…</div></div> : null}
            </div>
        </MainNavBars>
    );
};

module.exports = VaultRoute;
