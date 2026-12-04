// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "offline": "Download to Mac" on any title page (slot metaDownloadActions), also for titles the server does not
// hold yet: the server gets them first (POST /api/offline/fetch, the way Sentinel does) and the Mac app downloads each
// once it is in the library. Mac app 0.3.0 and later, or a browser that can keep downloads.

const React = require('react');
const PropTypes = require('prop-types');
const { api: serverApi } = require('stremio/common/serverApi');
const {
    byVideo, metaChoices, videoSummary, choiceStatus, videoLabel, videosToRequest, fetchBody, entriesFromFetch, fetchNote, wordsFor,
} = require('./logic');
const { offlineApiV2 } = require('./api');
const { useOfflineState } = require('./useOfflineState');
const { useSubtitlePrefs } = require('./useSubtitlePrefs');

const menuStyle = {
    position: 'fixed', zIndex: 1000, minWidth: '16rem', maxWidth: '22rem', padding: '0.35rem', borderRadius: '0.75rem',
    background: 'rgba(24, 24, 28, 0.98)', border: '1px solid rgba(255, 255, 255, 0.12)', boxShadow: '0 12px 32px rgba(0, 0, 0, 0.5)',
};
const itemStyle = {
    display: 'block', width: '100%', textAlign: 'left', padding: '0.55rem 0.7rem', borderRadius: '0.5rem', border: 0,
    background: 'transparent', color: '#fff', cursor: 'pointer', font: 'inherit',
};
const subStyle = { display: 'block', marginTop: '0.15rem', fontSize: '0.78rem', color: 'rgba(255, 255, 255, 0.6)' };
const noteStyle = { ...menuStyle, padding: '0.6rem 0.8rem', fontSize: '0.82rem', lineHeight: 1.4, color: 'rgba(255, 255, 255, 0.85)', cursor: 'pointer' };

const MetaButton = ({ meta, video, qualityProfileId, className }) => {
    const states = useOfflineState();
    const prefs = useSubtitlePrefs();
    const app = offlineApiV2();
    const w = wordsFor(app);
    const [menu, setMenu] = React.useState(null); // { top, right } while open
    const [busy, setBusy] = React.useState(false);
    const [note, setNote] = React.useState(null); // { text, top, right }: what happened, under the button for a while
    const button = React.useRef(null);
    const choices = React.useMemo(() => metaChoices(meta, video), [meta, video]);

    const metaId = meta ? meta.id : null;
    const videoId = video ? video.id : null;
    React.useEffect(() => { setNote(null); setMenu(null); }, [metaId, videoId]);
    React.useEffect(() => {
        if (!note) return undefined;
        const t = setTimeout(() => setNote(null), 9000);
        return () => clearTimeout(t);
    }, [note]);
    React.useEffect(() => {
        if (!menu) return undefined;
        const close = (e) => { if (!e || !e.target || !e.target.closest || !e.target.closest('[data-offline-menu]')) setMenu(null); };
        document.addEventListener('mousedown', close, true);
        window.addEventListener('resize', close);
        window.addEventListener('scroll', close, true);
        return () => {
            document.removeEventListener('mousedown', close, true);
            window.removeEventListener('resize', close);
            window.removeEventListener('scroll', close, true);
        };
    }, [menu]);

    if (!app || !choices.length) return null;
    const byVid = byVideo(states);

    const take = async (choice) => {
        setMenu(null);
        const wanted = videosToRequest(choice.videos, byVid);
        if (!wanted.length) return app.open();
        setBusy(true);
        setNote(null);
        const say = (text) => {
            const r = button.current ? button.current.getBoundingClientRect() : { bottom: 80, right: window.innerWidth - 16 };
            setNote({ text, top: r.bottom + 6, right: Math.max(8, window.innerWidth - r.right) });
        };
        try {
            const answer = await serverApi('POST', '/api/offline/fetch', fetchBody(meta, wanted, qualityProfileId));
            const entries = entriesFromFetch(meta, wanted, answer, prefs);
            app.add(entries);
            say(fetchNote(entries, w));
        } catch (e) {
            say(e.status === 403 ? 'Downloads are off for kids profiles.' : `The server could not be asked: ${e.message}`);
        } finally {
            setBusy(false);
        }
        return undefined;
    };

    const single = choices.length === 1;
    const current = videoSummary(choices[0].videos, byVid);
    const label = busy ? 'Asking the server…' : single || choices[0].key === 'episode' ? videoLabel(current, w) : `⬇ ${w.dl}`;
    const onClick = () => {
        if (busy) return;
        if (single) { take(choices[0]); return; }
        const r = button.current.getBoundingClientRect();
        setMenu(menu ? null : { top: r.bottom + 6, right: Math.max(8, window.innerWidth - r.right) });
    };
    const tip = single ? (choiceStatus(current, w) || `Download ${w.to} to watch without a connection. If the server does not have it yet, it gets it first.`)
        : `Download ${w.to} to watch without a connection. Episodes the server does not have yet are fetched there first.`;

    return (
        <React.Fragment>
            <button ref={button} type="button" className={className} title={tip} disabled={busy} aria-haspopup={single ? undefined : 'menu'} aria-expanded={single ? undefined : !!menu} onClick={onClick}>
                {label}{single ? null : ' ▾'}
            </button>
            {menu ?
                <div data-offline-menu="" role="menu" style={{ ...menuStyle, top: menu.top, right: menu.right }}>
                    {choices.map((c) => {
                        const status = choiceStatus(videoSummary(c.videos, byVid), w);
                        return (
                            <button key={c.key} type="button" role="menuitem" style={itemStyle} onClick={() => take(c)}
                                onMouseEnter={(e) => { e.currentTarget.style.background = 'rgba(255, 255, 255, 0.08)'; }}
                                onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent'; }}>
                                {c.label}
                                <span style={subStyle}>{status || (c.key === 'episode' ? `Download ${w.to}` : `Aired episodes, ${w.to}`)}</span>
                            </button>
                        );
                    })}
                </div>
                : null}
            {note && !menu ? <div role="status" style={{ ...noteStyle, top: note.top, right: note.right }} onClick={() => setNote(null)}>{note.text}</div> : null}
        </React.Fragment>
    );
};

MetaButton.propTypes = { meta: PropTypes.object, video: PropTypes.object, qualityProfileId: PropTypes.number, className: PropTypes.string };

module.exports = MetaButton;
