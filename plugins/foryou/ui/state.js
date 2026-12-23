// Copyright (C) 2017-2026 HomeBot Cinema
// Shared client state & API helpers for the "foryou" plugin UI (BoardRows, ForYouPage, TitleFeedback).

const { api } = require('stremio/common/serverApi');

const cache = new Map();
const listeners = new Set();

function notify(detail) {
    listeners.forEach((fn) => {
        try { fn(detail); } catch (_) { /* ignore */ }
    });
}

function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
}

function invalidateCache() {
    cache.clear();
}

function activeProfileKey(profileId) {
    if (profileId !== undefined && profileId !== null && profileId !== '') return String(profileId);
    if (typeof window !== 'undefined' && window.ssoProfile && window.ssoProfile.id) return String(window.ssoProfile.id);
    return 'default';
}

function keyOf({ profileId, scope = 'board', type = 'all', onServer = false, excludeIds = [] } = {}) {
    return `${activeProfileKey(profileId)}:${scope}:${type}:${onServer ? 1 : 0}:${(excludeIds || []).join(',')}`;
}

async function fetchRows({ profileId, scope = 'board', type = 'all', onServer = false, excludeIds = [], force = false } = {}) {
    const k = keyOf({ profileId, scope, type, onServer, excludeIds });
    if (!force && cache.has(k)) return cache.get(k);
    const q = new URLSearchParams();
    q.set('scope', scope);
    if (type && type !== 'all') q.set('type', type);
    if (onServer) q.set('onServer', '1');
    if (excludeIds && excludeIds.length) q.set('exclude', excludeIds.slice(0, 40).join(','));
    const data = await api('GET', `/api/foryou/rows?${q.toString()}`);
    if (!data || !data.building) cache.set(k, data);
    return data;
}

async function sendFeedback({ imdbId, type, signal }) {
    const res = await api('POST', '/api/foryou/feedback', { imdbId, type, signal });
    invalidateCache();
    notify({ kind: 'feedback', imdbId, type, signal });
    return res;
}

async function refreshRecommendations() {
    await api('POST', '/api/foryou/refresh');
    invalidateCache();
    notify({ kind: 'refresh' });
}

async function saveBase(base) {
    const res = await api('PUT', '/api/foryou/base', { base });
    invalidateCache();
    notify({ kind: 'base' });
    return res;
}

/**
 * What an open page does when something changes. A like or a dismiss only updates the cards on screen: refetching there
 * would reshuffle the page under the person's hands.
 */
function follow(setData, reload) {
    return subscribe((event) => {
        if (event.kind === 'feedback') {
            setData((prev) => (prev ? { ...prev, rows: applyOptimisticFeedback(prev.rows, event.imdbId, event.signal) } : prev));
        } else {
            reload();
        }
    });
}

function applyOptimisticFeedback(rows, imdbId, signal) {
    if (!Array.isArray(rows)) return rows;
    return rows
        .map((row) => ({
            ...row,
            items: (row.items || [])
                .filter((it) => !(signal === -1 && it.id === imdbId))
                .map((it) => (it.id === imdbId ? { ...it, feedback: signal } : it)),
        }))
        .filter((row) => row.items.length > 0);
}

module.exports = {
    subscribe,
    invalidateCache,
    fetchRows,
    sendFeedback,
    refreshRecommendations,
    saveBase,
    follow,
    applyOptimisticFeedback,
    keyOf,
};
