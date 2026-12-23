// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "companion": Home panel in the player (slot playerControls): auto-dim switch, dimmer and light scenes.
// Admin only, and hidden unless the companion is connected and its room lights are set up.

const React = require('react');
const classnames = require('classnames');
const { Button } = require('stremio/components');
const { api, isAdmin } = require('stremio/common/serverApi');
const { statusLine } = require('./logic');
const styles = require('./HomeControl.less');

const URL = '/api/companion/home';
const OPEN_POLL_MS = 3000;
const CLOSED_POLL_MS = 30000;
const SWATCHES = { ambient: '#ffb46b', warm: '#ff8a2a', red: '#e5383b', full: '#f4f6ff', off: '#3a3a44' };

const HomeControl = () => {
    const [home, setHome] = React.useState(null);
    const [open, setOpen] = React.useState(false);
    const [failed, setFailed] = React.useState(false);
    // the dimmer's position while a finger is on it; null shows what the lights are at
    const [dragging, setDragging] = React.useState(null);
    // a slow poll answered after a tap must not put the old state back
    const version = React.useRef(0);

    const load = React.useCallback(() => {
        const asked = version.current;
        api('GET', URL)
            .then((state) => { if (asked === version.current) setHome(state); })
            .catch(() => { if (asked === version.current) setHome(null); });
    }, []);

    React.useEffect(() => {
        if (!isAdmin()) return undefined;
        load();
        const timer = setInterval(load, open ? OPEN_POLL_MS : CLOSED_POLL_MS);
        return () => clearInterval(timer);
    }, [open, load]);

    React.useEffect(() => {
        if (!open) return undefined;
        // Escape closes the panel, not the player
        const onKeyDown = (event) => {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            event.stopImmediatePropagation();
            setOpen(false);
        };
        window.addEventListener('keydown', onKeyDown, true);
        return () => window.removeEventListener('keydown', onKeyDown, true);
    }, [open]);

    const change = React.useCallback((body, optimistic) => {
        const asked = ++version.current;
        setFailed(false);
        setHome((current) => current && { ...current, ...optimistic });
        api('POST', URL, body)
            .then((state) => { if (asked === version.current) setHome(state); })
            .catch(() => {
                if (asked !== version.current) return;
                setFailed(true);
                load();
            });
    }, [load]);

    // Sent on the input's native "change" (finger or mouse let go, or a key press). React's onChange is
    // really "input", which fires on every movement.
    const commit = React.useRef(null);
    commit.current = (level) => {
        setDragging(null);
        change({ level }, { level, hold: home && home.auto ? 'level' : null });
    };
    const slider = React.useCallback((node) => {
        if (node) node.addEventListener('change', (event) => commit.current(Number(event.target.value)));
    }, []);

    if (!home || !home.available) return null;
    // the scene the lamps show, also with Auto-dim off (an older companion only says what it holds)
    const shown = 'scene' in home ? home.scene : home.hold;

    return (
        <div className={styles['home-control']}>
            <Button
                className={classnames(styles['button'], { [styles['active']]: open })}
                title={'Home lights'}
                aria-label={'Home lights'}
                aria-expanded={open}
                tabIndex={-1}
                onClick={() => setOpen((value) => !value)}
            >
                <svg className={styles['icon']} viewBox={'0 0 24 24'} fill={'none'} stroke={'currentColor'} strokeWidth={1.8} strokeLinecap={'round'} strokeLinejoin={'round'} aria-hidden={'true'}>
                    <path d={'M9 18h6M10 21.5h4M12 2.5a6.5 6.5 0 0 0-3.8 11.8c.5.4.8 1 .8 1.6V16h6v-.1c0-.6.3-1.2.8-1.6A6.5 6.5 0 0 0 12 2.5z'} />
                </svg>
            </Button>
            {/* like the player's own menus: a click outside closes the panel without pausing the film */}
            {open ? <div className={styles['scrim']} onClick={() => setOpen(false)} /> : null}
            {
                open ?
                    <div className={styles['panel']} role={'dialog'} aria-label={'Home lights'}>
                        <Button
                            className={styles['auto-row']}
                            role={'switch'}
                            aria-checked={home.auto}
                            onClick={() => change({ auto: !home.auto }, { auto: !home.auto, hold: null })}
                        >
                            <span className={styles['auto-label']}>Auto-dim</span>
                            <span className={classnames(styles['switch'], { [styles['on']]: home.auto })} />
                        </Button>
                        <div className={styles['status']}>{statusLine(home)}</div>
                        {
                            'level' in home ?
                                <label className={styles['dimmer']}>
                                    <span className={styles['dimmer-label']}>Brightness</span>
                                    <span className={styles['dimmer-value']}>{dragging ?? home.level ?? 50}%</span>
                                    <input
                                        className={styles['slider']}
                                        type={'range'}
                                        min={1}
                                        max={100}
                                        value={dragging ?? Math.max(1, home.level ?? 50)}
                                        onChange={(event) => setDragging(Number(event.target.value))}
                                        ref={slider}
                                        onPointerCancel={() => setDragging(null)}
                                        onKeyDown={(event) => event.stopPropagation()}
                                    />
                                </label>
                                :
                                null
                        }
                        <div className={styles['scenes']}>
                            {home.scenes.map(({ id, name, color }) => (
                                <Button
                                    key={id}
                                    className={classnames(styles['scene'], { [styles['selected']]: shown === id })}
                                    aria-pressed={shown === id}
                                    onClick={() => change({ scene: id }, { scene: id, hold: home.auto ? id : null })}
                                >
                                    <span className={styles['swatch']} style={{ backgroundColor: color || SWATCHES[id] }} />
                                    <span>{name}</span>
                                </Button>
                            ))}
                        </div>
                        {failed ? <div className={styles['error']}>Could not reach the lights</div> : null}
                    </div>
                    :
                    null
            }
        </div>
    );
};

module.exports = HomeControl;
