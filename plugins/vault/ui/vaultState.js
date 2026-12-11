// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "vault" (UI): the unlock token, view preferences, and playback queue live in memory only.
// A reload, Lock, or the server's auto-lock (any 401 "vault_locked") forgets all of them.

const { api } = require('stremio/common/serverApi');
const { DEFAULT_PREFS, canPlayHere, shuffleList } = require('./logic');

const isDesktopApp = () => typeof window !== 'undefined' && typeof window.qt !== 'undefined';

let token = null;
let lastActivity = 0;
let prefs = { ...DEFAULT_PREFS };
let queue = { items: [], index: 0, shuffle: false, autoNext: true };

const tokenListeners = new Set();
const queueListeners = new Set();

function notifyQueue() {
    queueListeners.forEach((fn) => fn(queue));
}

function setToken(t) {
    token = t || null;
    lastActivity = Date.now();
    if (!token) {
        prefs = { ...DEFAULT_PREFS };
        queue = { items: [], index: 0, shuffle: false, autoNext: true };
        notifyQueue();
    }
    tokenListeners.forEach((fn) => fn(token));
}

const getToken = () => token;
const touch = () => { lastActivity = Date.now(); };
const idleFor = () => Date.now() - lastActivity;

function subscribe(fn) {
    tokenListeners.add(fn);
    return () => tokenListeners.delete(fn);
}

const getPrefs = () => prefs;
function updatePrefs(patch) {
    prefs = { ...prefs, ...patch };
    if (Object.prototype.hasOwnProperty.call(patch, 'autoNext')) {
        queue = { ...queue, autoNext: !!patch.autoNext };
        notifyQueue();
    }
    return prefs;
}

const getQueue = () => queue;
function subscribeQueue(fn) {
    queueListeners.add(fn);
    return () => queueListeners.delete(fn);
}
function setQueue({ items = [], index = 0, shuffle = false, autoNext = prefs.autoNext } = {}) {
    queue = {
        items: Array.isArray(items) ? items : [],
        index: Math.max(0, Math.min(index, Math.max(0, (items || []).length - 1))),
        shuffle: !!shuffle,
        autoNext: !!autoNext,
    };
    notifyQueue();
    return queue;
}
function setQueueIndex(index) {
    if (!queue.items.length) return queue;
    const bounded = Math.max(0, Math.min(index, queue.items.length - 1));
    queue = { ...queue, index: bounded };
    notifyQueue();
    return queue;
}
function setAutoNext(enabled) {
    prefs = { ...prefs, autoNext: !!enabled };
    queue = { ...queue, autoNext: !!enabled };
    notifyQueue();
    return queue;
}
function reshuffleQueue(currentFileId) {
    if (!queue.items.length) return queue;
    const current = queue.items.find((x) => x.id === currentFileId) || queue.items[queue.index];
    const items = shuffleList(queue.items, current ? current.id : null);
    queue = { ...queue, items, index: 0, shuffle: true };
    notifyQueue();
    return queue;
}
function clearQueue() {
    queue = { items: [], index: 0, shuffle: false, autoNext: prefs.autoNext };
    notifyQueue();
}

/** api() with the unlock token; a "vault_locked" answer forgets the token. */
async function vaultApi(method, url, body) {
    try {
        touch();
        return await api(method, url, body, token ? { 'X-Vault-Token': token } : undefined);
    } catch (e) {
        if (e.status === 401 && e.message === 'vault_locked') setToken(null);
        throw e;
    }
}

async function lock() {
    const t = token;
    setToken(null);
    if (t) {
        try {
            await api('POST', '/api/vault/lock', {}, { 'X-Vault-Token': t });
        } catch (_) {
            // locked locally anyway; the server's session expires on its own
        }
    }
}

async function fetchThumbUrl(id, signal) {
    const res = await fetch(`/api/vault/thumb/${Number(id)}`, {
        credentials: 'same-origin',
        cache: 'no-store',
        headers: token ? { 'X-Vault-Token': token } : undefined,
        signal,
    });
    if (res.status === 401) {
        try {
            const err = await res.json();
            if (err && err.error === 'vault_locked') setToken(null);
        } catch (_) { /* ignore */ }
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return URL.createObjectURL(await res.blob());
}

async function playVaultFile(core, navigate, file, { replace = false } = {}) {
    if (!file || !file.id) return { ok: false, reason: 'missing' };
    const link = await vaultApi('GET', `/api/vault/link/${file.id}`);
    if (!canPlayHere({ webPlayable: link.webPlayable, desktop: isDesktopApp() })) {
        return { ok: false, reason: 'not_web_playable' };
    }
    const encoded = await core.transport.encodeStream({
        name: 'Locked folder',
        description: '',
        url: `${window.location.origin}${link.url}`,
        behaviorHints: { notWebReady: false },
    });
    if (typeof encoded === 'string') {
        navigate(`/player/${encodeURIComponent(encoded)}`, replace ? { replace: true } : undefined);
        return { ok: true };
    }
    return { ok: false, reason: 'encode_failed' };
}

module.exports = {
    isDesktopApp,
    setToken,
    getToken,
    touch,
    idleFor,
    subscribe,
    getPrefs,
    updatePrefs,
    getQueue,
    subscribeQueue,
    setQueue,
    setQueueIndex,
    setAutoNext,
    reshuffleQueue,
    clearQueue,
    vaultApi,
    lock,
    fetchThumbUrl,
    playVaultFile,
};
