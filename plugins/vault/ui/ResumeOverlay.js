// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "vault": player overlay (slot playerOverlays) for Locked folder streams.
// 1. Saves private resume points & marks finished videos watched (authenticates via ?g= grant).
// 2. Exposes Prev/Next/Shuffle/Auto-Next queue controls and a Plex/Jellyfin-style Up Next countdown card
//    while the vault session stays unlocked in memory, hooking into Player.js via reportPlaybackNav.

const React = require('react');
const PropTypes = require('prop-types');
const { useNavigate } = require('react-router');
const { useCore } = require('stremio/core');
const { api } = require('stremio/common/serverApi');
const { parseVaultStream, shouldResume, duration } = require('./logic');
const V = require('./vaultState');
const Thumb = require('./Thumb');
const styles = require('./styles.less');

const TICK_MS = 15000;
const PAUSED_EVERY_MS = 60000;
const UP_NEXT_WINDOW_MS = 10000;

const stop = (event) => event.stopPropagation();

const save = (ref, positionMs, durationMs, keepalive = false) => {
    const body = JSON.stringify({ g: ref.g, positionMs, durationMs });
    const url = `/api/vault/progress/${ref.id}`;
    if (keepalive) {
        return fetch(url, { method: 'POST', credentials: 'same-origin', keepalive: true, headers: { 'Content-Type': 'application/json' }, body }).catch(() => null);
    }
    return api('POST', url, { g: ref.g, positionMs, durationMs }).catch(() => null);
};

const ResumeOverlay = ({ streamUrl, timeMs, durationMs, paused, live, controlsHidden, menusOpen, seekTo, reportPlaybackNav }) => {
    const navigate = useNavigate();
    const core = useCore();
    const ref = React.useMemo(() => parseVaultStream(streamUrl), [streamUrl]);
    const latest = React.useRef({ timeMs, durationMs, paused });
    latest.current = { timeMs, durationMs, paused };
    const resumed = React.useRef(false);
    const lastSave = React.useRef(0);
    const advancing = React.useRef(false);
    const [queue, setQueue] = React.useState(V.getQueue);
    const [token, setToken] = React.useState(V.getToken);
    const [dismissedId, setDismissedId] = React.useState(null);
    const [drawerOpen, setDrawerOpen] = React.useState(false);

    React.useEffect(() => V.subscribeQueue(setQueue), []);
    React.useEffect(() => V.subscribe(setToken), []);
    React.useEffect(() => {
        if (!drawerOpen) return undefined;
        const onKey = (e) => { if (e.key === 'Escape') setDrawerOpen(false); };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [drawerOpen]);

    const fileId = ref ? ref.id : null;
    React.useEffect(() => {
        resumed.current = false;
        advancing.current = false;
        setDismissedId(null);
        if (fileId) {
            const q = V.getQueue();
            const found = q.items.findIndex((x) => x.id === fileId);
            if (found >= 0 && found !== q.index) V.setQueueIndex(found);
        }
    }, [fileId]);

    const known = Number.isFinite(durationMs) && durationMs > 0;
    React.useEffect(() => {
        if (!ref || !known || resumed.current) return;
        resumed.current = true;
        api('GET', `/api/vault/progress/${ref.id}?g=${encodeURIComponent(ref.g)}`)
            .then((r) => {
                const p = r && r.progress ? r.progress.positionMs : null;
                if (shouldResume(p, latest.current.durationMs) && typeof seekTo === 'function') seekTo(p);
            })
            .catch(() => null);
    }, [ref, known, seekTo]);

    React.useEffect(() => {
        if (!ref) return undefined;
        const tick = () => {
            const p = latest.current;
            if (!Number.isFinite(p.timeMs) || !Number.isFinite(p.durationMs) || p.durationMs <= 0) return;
            const now = Date.now();
            if (p.paused && now - lastSave.current < PAUSED_EVERY_MS) return;
            lastSave.current = now;
            V.touch();
            save(ref, p.timeMs, p.durationMs);
        };
        const t = setInterval(tick, TICK_MS);
        const onHide = () => {
            const p = latest.current;
            if (Number.isFinite(p.timeMs) && Number.isFinite(p.durationMs)) save(ref, p.timeMs, p.durationMs, true);
        };
        window.addEventListener('pagehide', onHide);
        return () => {
            clearInterval(t);
            window.removeEventListener('pagehide', onHide);
            onHide(); // leaving the player or advancing
        };
    }, [ref]);

    const queueActive = !!ref && !!token && queue.items.length > 0;
    const currentIndex = React.useMemo(() => {
        if (!queueActive) return -1;
        const idx = queue.items.findIndex((x) => x.id === ref.id);
        return idx >= 0 ? idx : queue.index;
    }, [queueActive, queue.items, queue.index, ref]);

    const currentItem = currentIndex >= 0 ? queue.items[currentIndex] : null;
    const currentTitle = currentItem && currentItem.name ? currentItem.name : '';
    const nextItem = currentIndex >= 0 && currentIndex < queue.items.length - 1 ? queue.items[currentIndex + 1] : null;

    const jumpTo = React.useCallback(async (targetIdx) => {
        const q = V.getQueue();
        if (advancing.current || targetIdx < 0 || targetIdx >= q.items.length) return;
        advancing.current = true;
        try {
            if (ref && Number.isFinite(latest.current.timeMs) && Number.isFinite(latest.current.durationMs)) {
                save(ref, latest.current.timeMs, latest.current.durationMs, true);
            }
            const target = q.items[targetIdx];
            V.setQueueIndex(targetIdx);
            const r = await V.playVaultFile(core, navigate, target, { replace: true });
            if (!r.ok) advancing.current = false;
        } catch (_) {
            advancing.current = false;
        }
    }, [core, navigate, ref]);

    const dismissed = !!ref && dismissedId === ref.id;

    React.useEffect(() => {
        if (typeof reportPlaybackNav !== 'function') return undefined;
        if (!queueActive || !nextItem) {
            reportPlaybackNav(null);
            return undefined;
        }
        reportPlaybackNav({
            hasNext: true,
            nextTitle: nextItem.name,
            onNext: () => jumpTo(currentIndex + 1),
            onEnded: () => {
                if (queue.autoNext && !dismissed && nextItem && V.getToken()) {
                    jumpTo(currentIndex + 1);
                    return true;
                }
                return false;
            },
        });
        return () => reportPlaybackNav(null);
    }, [queueActive, nextItem, currentIndex, queue.autoNext, dismissed, jumpTo, reportPlaybackNav]);

    if (!ref || !queueActive || live) return null;

    const remainingMs = known && Number.isFinite(timeMs) ? Math.max(0, durationMs - timeMs) : null;
    const showTitle = !!currentTitle && !controlsHidden && !menusOpen && !drawerOpen;
    const showUpNext = !!nextItem && !dismissed && !menusOpen && !drawerOpen && known && durationMs > 15000 && remainingMs !== null && remainingMs <= UP_NEXT_WINDOW_MS && remainingMs > 0;
    const showDrawerTab = queue.items.length > 1 && !controlsHidden && !menusOpen && !drawerOpen;
    if (!showTitle && !showUpNext && !showDrawerTab && !drawerOpen) return null;

    const countdownSec = remainingMs !== null ? Math.max(1, Math.ceil(remainingMs / 1000)) : 0;

    return (
        <React.Fragment>
            {showTitle ? (
                <div className={styles['player-title']} title={currentTitle}>
                    <span className={styles['player-title-text']}>{currentTitle}</span>
                </div>
            ) : null}
            {showDrawerTab ? (
                <button
                    type="button"
                    className={styles['folder-drawer-tab']}
                    aria-label="Show videos in this folder"
                    title="Videos in this folder"
                    onClick={(e) => { e.stopPropagation(); setDrawerOpen(true); }}
                    onPointerDown={stop}
                    onTouchEnd={stop}
                >
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M15 6l-6 6 6 6" />
                    </svg>
                </button>
            ) : null}

            {drawerOpen ? (
                <div
                    className={styles['folder-drawer-scrim']}
                    onMouseDown={stop}
                    onPointerDown={stop}
                    onClick={(e) => { e.stopPropagation(); setDrawerOpen(false); }}
                >
                    <aside
                        className={styles['folder-drawer']}
                        role="dialog"
                        aria-label="Videos in this folder"
                        onClick={stop}
                    >
                        <div className={styles['folder-drawer-head']}>
                            <div>
                                <div className={styles['folder-drawer-title']}>In this folder</div>
                                <div className={styles['folder-drawer-sub']}>{currentIndex + 1} of {queue.items.length} videos</div>
                            </div>
                            <button
                                type="button"
                                className={styles['folder-drawer-close']}
                                aria-label="Close folder videos"
                                onClick={() => setDrawerOpen(false)}
                            >
                                ×
                            </button>
                        </div>
                        <div className={styles['folder-drawer-list']}>
                            {queue.items.map((item, idx) => {
                                const active = idx === currentIndex;
                                return (
                                    <button
                                        key={item.id}
                                        type="button"
                                        className={active ? `${styles['folder-drawer-item']} ${styles['active']}` : styles['folder-drawer-item']}
                                        onClick={() => {
                                            setDrawerOpen(false);
                                            if (!active) jumpTo(idx);
                                        }}
                                    >
                                        <span className={styles['folder-drawer-thumb']}>
                                            <Thumb id={item.id} label="▶" />
                                            {item.durationMs ? <span className={styles['duration']}>{duration(item.durationMs)}</span> : null}
                                        </span>
                                        <span className={styles['folder-drawer-meta']}>
                                            <span className={styles['folder-drawer-name']}>{item.name}</span>
                                            <span className={styles['folder-drawer-state']}>
                                                {active ? 'Now playing' : `#${idx + 1}`}
                                            </span>
                                        </span>
                                    </button>
                                );
                            })}
                        </div>
                    </aside>
                </div>
            ) : null}

            {showUpNext ? (
                <div
                    className={styles['player-hud']}
                    onMouseDown={stop}
                    onClick={stop}
                    onDoubleClick={stop}
                    onTouchEnd={stop}
                >
                    <div className={styles['up-next']} role="region" aria-label="Up next">
                        <div className={styles['up-next-thumb']}>
                            <Thumb id={nextItem.id} label="▶" />
                            {nextItem.durationMs ? <span className={styles['duration']}>{duration(nextItem.durationMs)}</span> : null}
                        </div>
                        <div className={styles['up-next-info']}>
                            <div className={styles['up-next-eyebrow']}>
                                {queue.autoNext ? `${queue.shuffle ? 'Shuffled · ' : ''}Up next in ${countdownSec}s` : 'Next in queue'} · {currentIndex + 2}/{queue.items.length}
                            </div>
                            <div className={styles['up-next-title']}>{nextItem.name}</div>
                            <div className={styles['up-next-actions']}>
                                <button type="button" className={styles['up-next-play']} onClick={() => jumpTo(currentIndex + 1)}>▶ Play now</button>
                                <button type="button" className={styles['up-next-dismiss']} onClick={() => setDismissedId(ref.id)}>
                                    {queue.autoNext ? 'Cancel' : 'Dismiss'}
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            ) : null}
        </React.Fragment>
    );
};

ResumeOverlay.propTypes = {
    streamUrl: PropTypes.string,
    timeMs: PropTypes.number,
    durationMs: PropTypes.number,
    paused: PropTypes.bool,
    live: PropTypes.bool,
    controlsHidden: PropTypes.bool,
    menusOpen: PropTypes.bool,
    seekTo: PropTypes.func,
    reportPlaybackNav: PropTypes.func,
};

module.exports = ResumeOverlay;
