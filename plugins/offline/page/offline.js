// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "offline": the downloads page of a web browser (/offline.html). Lists what is kept in this browser and what is
// still downloading, plays it with <video> and its saved subtitles, and remembers where you stopped. No React and no
// server calls of its own: everything comes from ../ui/browser/engine.js, which also carries on downloading while this
// page is open. In the Mac app it hands over to the app's own "On this Mac".

const { browserOffline, supported, formatBytes } = require('../ui/browser/engine');
const { epTag } = require('../ui/browser/model');

const $app = document.getElementById('app');
const $player = document.getElementById('player');
const $video = document.getElementById('p-video');
const $ptitle = document.getElementById('p-title');
const $next = document.getElementById('p-next');

const ICON = {
    play: '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>',
    pause: '<svg viewBox="0 0 24 24"><path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/></svg>',
    retry: '<svg viewBox="0 0 24 24"><path d="M17.65 6.35A7.96 7.96 0 0 0 12 4a8 8 0 1 0 7.73 10h-2.08A6 6 0 1 1 12 6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z"/></svg>',
    del: '<svg viewBox="0 0 24 24"><path d="M6 19a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/></svg>',
};

const LANGS = {
    eng: 'English', hin: 'Hindi', spa: 'Spanish', fra: 'French', deu: 'German', ita: 'Italian', por: 'Portuguese', rus: 'Russian',
    jpn: 'Japanese', kor: 'Korean', zho: 'Chinese', ara: 'Arabic', nld: 'Dutch', swe: 'Swedish', nor: 'Norwegian', dan: 'Danish',
    fin: 'Finnish', pol: 'Polish', tur: 'Turkish', ell: 'Greek', heb: 'Hebrew', tam: 'Tamil', tel: 'Telugu', mal: 'Malayalam',
    kan: 'Kannada', ben: 'Bengali', mar: 'Marathi', urd: 'Urdu', ind: 'Indonesian', tha: 'Thai', vie: 'Vietnamese', ukr: 'Ukrainian',
};
const langName = (l) => (l ? LANGS[l] || l.toUpperCase() : 'Subtitles');

const esc = (s) => String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' }[c]));
const pct = (a, b) => (b ? Math.max(0, Math.min(100, Math.floor((a / b) * 100))) : 0);
const clock = (s) => {
    const t = Math.max(0, Math.floor(s || 0));
    const h = Math.floor(t / 3600);
    const m = Math.floor((t % 3600) / 60);
    return h ? `${h}h ${m}m` : `${m}m`;
};

let api = null;
let items = [];
let storage = null;
const posters = new Map(); // id -> object URL (or '' while loading / none saved)
let playing = null; // { id, urls: [] }

function posterFor(it) {
    if (!posters.has(it.id)) {
        posters.set(it.id, '');
        if (it.posterSaved) api.posterUrl(it.id).then((u) => { if (u) { posters.set(it.id, u); render(); } });
    }
    return posters.get(it.id) || (navigator.onLine && it.poster) || '';
}
const bg = (url) => (url ? ` style="background-image:url('${esc(url)}')"` : '');

function stateLine(it) {
    if (it.state === 'failed' || it.state === 'signin') return `<div class="meta err">${esc(it.error || 'Stopped')}</div>`;
    if (it.state === 'paused') return `<div class="meta">Paused · ${pct(it.bytes, it.size)}% of ${formatBytes(it.size)}</div>`;
    if (it.state === 'waiting') return `<div class="meta">${esc(it.note || 'Waiting for the server')}</div>`;
    if (it.state === 'queued' && !it.bytes) return `<div class="meta">${esc(it.note || 'Queued')}</div>`;
    const of = it.size ? ` · ${formatBytes(it.bytes)} of ${formatBytes(it.size)}` : '';
    return `<div class="meta">${esc(it.note ? `${it.note} · ` : '')}${pct(it.bytes, it.size)}%${of}</div>`;
}

function activeRow(it) {
    const ep = epTag(it);
    const paused = ['paused', 'failed', 'signin'].includes(it.state);
    const btn = paused ? `<button class="icon-btn" data-act="resume" data-id="${esc(it.id)}" title="${it.state === 'paused' ? 'Resume' : 'Try again'}">${it.state === 'paused' ? ICON.play : ICON.retry}</button>`
        : it.state === 'waiting' ? '' : `<button class="icon-btn" data-act="pause" data-id="${esc(it.id)}" title="Pause">${ICON.pause}</button>`;
    const bar = it.state === 'waiting' ? '' : `<div class="progress${paused ? ' paused' : ''}"><i style="width:${pct(it.bytes, it.size)}%"></i></div>`;
    return `<div class="row">
        <div class="thumb"${bg(posterFor(it))}></div>
        <div class="main"><div class="name">${esc(it.title)}${ep ? ` · ${ep}` : ''}</div>${stateLine(it)}${bar}</div>
        ${btn}
        <button class="icon-btn" data-act="remove" data-id="${esc(it.id)}" title="Remove">${ICON.del}</button>
    </div>`;
}

function watchedBar(it) {
    if (it.watched) return '<div class="bar"><i style="width:100%"></i></div>';
    return it.position > 30 && it.duration ? `<div class="bar"><i style="width:${pct(it.position, it.duration)}%"></i></div>` : '';
}

function movieCard(it) {
    const p = posterFor(it);
    return `<div class="card">
        <button class="poster" data-act="play" data-id="${esc(it.id)}"${bg(p)} title="Play ${esc(it.title)}">${p ? '' : esc((it.title || '?')[0])}<span class="hover">${ICON.play}</span>${watchedBar(it)}</button>
        <button class="del" data-act="remove" data-id="${esc(it.id)}" title="Remove from this browser" aria-label="Remove">${ICON.del}</button>
        <div class="ctitle">${esc(it.title)}</div>
        <div class="cmeta">${[it.year, it.resolution, formatBytes(it.size)].filter(Boolean).map(esc).join(' · ')}</div>
    </div>`;
}

function episodeRow(it) {
    const where = it.watched ? '<span class="watched">Watched</span>' : it.position > 30 && it.duration ? `${clock(it.duration - it.position)} left` : formatBytes(it.size);
    return `<div class="row play" data-act="play" data-id="${esc(it.id)}" title="Play">
        <div class="chip">${esc(epTag(it) || 'Episode')}</div>
        <div class="main"><div class="name">${esc(it.name || it.title)}</div><div class="meta">${where}</div></div>
        <button class="icon-btn" data-act="play" data-id="${esc(it.id)}" title="Play">${ICON.play}</button>
        <button class="icon-btn" data-act="remove" data-id="${esc(it.id)}" title="Remove from this browser">${ICON.del}</button>
    </div>`;
}

function notes() {
    const out = [];
    if (!navigator.onLine) out.push('<div class="note"><b>You are offline.</b> Your downloads play; anything unfinished carries on when you are back online.</div>');
    if (storage && !storage.persisted && items.length) {
        const safari = /Safari\//.test(navigator.userAgent) && !/Chrome|Chromium|Edg\//.test(navigator.userAgent);
        const standalone = window.matchMedia && window.matchMedia('(display-mode: standalone)').matches;
        const why = safari && !standalone
            ? 'Safari clears what a site keeps after 7 days without a visit. Choose <b>File › Add to Dock</b> and use Cinema from the Dock to keep downloads.'
            : 'The browser may clear downloads when the disk is nearly full.';
        out.push(`<div class="note warn"><span>${why}</span>${safari && !standalone ? '' : '<button class="btn small" data-act="persist">Keep them</button>'}</div>`);
    }
    return out.join('');
}

function render() {
    if (!api) return;
    const active = items.filter((i) => i.state !== 'done').sort((a, b) => a.addedAt - b.addedAt);
    const done = items.filter((i) => i.state === 'done').sort((a, b) => (b.playedAt || b.doneAt || 0) - (a.playedAt || a.doneAt || 0));
    const movies = done.filter((i) => i.type !== 'series');
    const shows = new Map();
    done.filter((i) => i.type === 'series').forEach((i) => {
        const k = i.libraryId || i.imdbId || i.title;
        if (!shows.has(k)) shows.set(k, []);
        shows.get(k).push(i);
    });
    const used = items.reduce((n, i) => n + (i.state === 'done' ? i.size || 0 : i.bytes || 0), 0);
    const free = storage && storage.quota ? Math.max(0, storage.quota - storage.usage) : null;
    let html = `<div class="top">
        <div><h1><span class="mark"></span>Downloads</h1><div class="sub">Kept in this browser, to watch without a connection.</div></div>
        <div class="actions"><a class="btn" href="/">← Back to Cinema</a></div>
    </div>`;
    if (items.length) html += `<div class="storage">${formatBytes(used)} used${free !== null ? ` · ${formatBytes(free)} free for this browser` : ''}</div>`;
    html += notes();
    if (!items.length) {
        html += `<div class="empty"><div class="art"></div><b>Nothing downloaded yet</b>
            Open a movie or show in Cinema and press <b>⬇ Download</b>. It is kept in this browser, so you can watch it on a plane.
            Downloads continue while a Cinema tab is open.</div>`;
    }
    if (active.length) {
        html += '<h2>Downloading</h2>';
        html += active.map(activeRow).join('');
        html += '<p class="hint">Downloads continue while this page or Cinema is open in a tab, and pick up where they stopped.</p>';
    }
    if (movies.length) html += `<h2>Movies</h2><div class="grid">${movies.map(movieCard).join('')}</div>`;
    if (shows.size) {
        html += '<h2>Shows</h2>';
        for (const eps of shows.values()) {
            eps.sort((a, b) => (a.season - b.season) || (a.episode - b.episode));
            html += `<div class="show"><div class="show-head"><div class="thumb"${bg(posterFor(eps[0]))}></div><div><b>${esc(eps[0].title)}</b><div class="meta">${eps.length} episode${eps.length === 1 ? '' : 's'}</div></div></div>${eps.map(episodeRow).join('')}</div>`;
        }
    }
    $app.innerHTML = html;
}

function confirmRemove(it) {
    return new Promise((resolve) => {
        const bgEl = document.createElement('div');
        bgEl.className = 'modal-bg';
        const unfinished = it.state !== 'done';
        bgEl.innerHTML = `<div class="modal" role="dialog" aria-modal="true">
            <h3>${unfinished ? 'Stop and remove' : 'Remove'} ${esc(it.title)}${epTag(it) ? ` ${epTag(it)}` : ''}?</h3>
            <p>${unfinished ? 'What was downloaded so far is deleted from this browser.' : 'It is deleted from this browser.'} It stays on the server.</p>
            <div class="actions"><button class="btn" data-a="no">Keep it</button><button class="btn danger" data-a="yes">Remove</button></div>
        </div>`;
        const done = (v) => { bgEl.remove(); document.removeEventListener('keydown', onKey); resolve(v); };
        const onKey = (e) => { if (e.key === 'Escape') done(false); };
        bgEl.addEventListener('click', (e) => {
            const a = e.target.closest('[data-a]');
            if (a) done(a.dataset.a === 'yes'); else if (e.target === bgEl) done(false);
        });
        document.addEventListener('keydown', onKey);
        document.body.appendChild(bgEl);
        bgEl.querySelector('[data-a="no"]').focus();
    });
}

// ---- player ----

function nextEpisode(it) {
    if (it.type !== 'series') return null;
    return items.filter((i) => i.state === 'done' && i.type === 'series' && (i.libraryId || i.imdbId || i.title) === (it.libraryId || it.imdbId || it.title))
        .filter((i) => i.season > it.season || (i.season === it.season && i.episode > it.episode))
        .sort((a, b) => (a.season - b.season) || (a.episode - b.episode))[0] || null;
}

function savePosition() {
    if (!playing || !Number.isFinite($video.duration)) return;
    api.savePosition(playing.id, $video.currentTime, $video.duration);
}

function closePlayer() {
    if (!playing) return;
    savePosition();
    $video.pause();
    $video.removeAttribute('src');
    while ($video.firstChild) $video.removeChild($video.firstChild);
    $video.load();
    playing.urls.forEach((u) => URL.revokeObjectURL(u));
    playing = null;
    $player.hidden = true;
    document.documentElement.classList.remove('playing');
    if (document.fullscreenElement && document.exitFullscreen) document.exitFullscreen().catch(() => null);
    render();
}

async function play(id) {
    const it = items.find((i) => i.id === id);
    if (!it) return;
    if (playing) closePlayer();
    const url = await api.videoUrl(id);
    if (!url) { await api.checkFiles(); return; }
    const subs = await api.subtitles(id);
    playing = { id, urls: [url, ...subs.map((s) => s.url)] };
    $ptitle.textContent = `${it.title}${epTag(it) ? ` · ${epTag(it)}` : ''}`;
    subs.forEach((s, n) => {
        const t = document.createElement('track');
        t.kind = 'subtitles';
        t.src = s.url;
        t.srclang = s.lang ? s.lang.slice(0, 3) : 'und';
        t.label = subs.filter((x) => x.lang === s.lang).length > 1 ? `${langName(s.lang)} ${n + 1}` : langName(s.lang);
        if (it.subPick && it.subPick !== 'off' && s.lang === it.subPick && !$video.querySelector('track[default]')) t.default = true;
        $video.appendChild(t);
    });
    $next.hidden = true;
    $video.src = url;
    $player.hidden = false;
    document.documentElement.classList.add('playing');
    $video.addEventListener('loadedmetadata', () => {
        if (it.position > 30 && it.duration && it.position < it.duration - 60) $video.currentTime = it.position;
        [...$video.textTracks].forEach((tt) => { tt.mode = tt.language && it.subPick === tt.language && it.subPick !== 'off' ? 'showing' : 'disabled'; });
    }, { once: true });
    $video.play().catch(() => null);
    $video.focus();
}

$video.addEventListener('pause', savePosition);
$video.addEventListener('ended', () => {
    savePosition();
    const it = playing && items.find((i) => i.id === playing.id);
    const next = it && nextEpisode(it);
    if (next) { $next.hidden = false; $next.dataset.id = next.id; }
});
setInterval(() => { if (playing && !$video.paused) savePosition(); }, 5000);
window.addEventListener('pagehide', savePosition);

$player.addEventListener('click', (e) => {
    const b = e.target.closest('[data-p]');
    if (!b) return;
    if (b.dataset.p === 'close') closePlayer();
    if (b.dataset.p === 'next' && b.dataset.id) play(b.dataset.id);
});
document.addEventListener('keydown', (e) => {
    if (!playing || document.querySelector('.modal-bg')) return;
    if (e.key === 'Escape' && !document.fullscreenElement) closePlayer();
});

// ---- list actions ----

$app.addEventListener('click', async (e) => {
    const el = e.target.closest('[data-act]');
    if (!el) return;
    e.stopPropagation();
    const id = el.dataset.id;
    const it = items.find((i) => i.id === id);
    switch (el.dataset.act) {
        case 'play': play(id); break;
        case 'pause': api.pause(id); break;
        case 'resume': api.resume(id); break;
        case 'remove': if (it && await confirmRemove(it)) { api.remove(id); posters.delete(id); } break;
        case 'persist': await api.persist(); storage = await api.storage(); render(); break;
        default:
    }
});

async function refreshStorage() {
    storage = await api.storage().catch(() => null);
    render();
}

function start() {
    const mac = window.cinemaDesktop && window.cinemaDesktop.offline;
    if (mac) {
        $app.innerHTML = '<div class="empty"><div class="art"></div><b>Opening On this Mac…</b>The Mac app keeps its downloads itself.</div>';
        mac.open();
        return;
    }
    api = supported() ? browserOffline() : null;
    if (!api) {
        $app.innerHTML = `<div class="empty"><div class="art"></div><b>This browser can't keep downloads</b>
            Use Chrome, or Safari 17 or later (on a Mac, iPhone or iPad), or the HomeBot Cinema app for Mac.
            <p><a class="btn" href="/">← Back to Cinema</a></p></div>`;
        return;
    }
    api.watch((all) => {
        items = all;
        if (playing && !all.some((i) => i.id === playing.id)) closePlayer();
        render();
    });
    api.checkFiles();
    refreshStorage();
    setInterval(refreshStorage, 30000);
    window.addEventListener('online', () => { api.sync(); render(); });
    window.addEventListener('offline', render);
}

start();
