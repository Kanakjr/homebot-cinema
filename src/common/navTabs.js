// Copyright (C) 2017-2026 HomeBot Cinema
// The sidebar tabs, in order. The number-key shortcuts (1–7/8) follow the same list, so the two cannot drift apart.

const { slot } = require('stremio/plugins');

const BASE_TABS = [
    { id: 'board', label: 'Home', icon: 'home', href: '/' },
    { id: 'discover', label: 'Discover', icon: 'discover', href: '/discover' },
    { id: 'library', label: 'Library', icon: 'library', href: '/library' },
    { id: 'server', label: 'Server', icon: 'movies', href: '/server' },
    { id: 'calendar', label: 'Calendar', icon: 'calendar', href: '/calendar' },
    { id: 'downloads', label: 'Downloads', icon: 'download', href: '/downloads' },
    { id: 'settings', label: 'SETTINGS', icon: 'settings', href: '/settings' },
];
const ADMIN_TAB = { id: 'admin', label: 'Admin', icon: 'person', href: '/admin' };

const navTabs = (isAdmin) => {
    const tabs = isAdmin ? [...BASE_TABS, ADMIN_TAB] : [...BASE_TABS];
    const insertedAfter = new Map();
    for (const item of slot('sidebarTabs')) {
        if (!item || !item.id || !item.href) continue;
        const tab = { id: item.id, label: item.label || item.id, icon: item.icon || 'star', href: item.href };
        const baseIdx = item.after ? tabs.findIndex((t) => t.id === item.after) : -1;
        if (baseIdx !== -1) {
            const offset = insertedAfter.get(item.after) || 0;
            tabs.splice(baseIdx + 1 + offset, 0, tab);
            insertedAfter.set(item.after, offset + 1);
        } else {
            const settingsIdx = tabs.findIndex((t) => t.id === 'settings');
            tabs.splice(settingsIdx === -1 ? tabs.length : settingsIdx, 0, tab);
        }
    }
    return tabs;
};

module.exports = { navTabs };
