// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "torrents" (UI): Weekly Popular/Trending charts, Home board row, multi-indexer search,
// season packs, title-page Releases & Packs panel with season selector, and Admin > Torrents tab.

const React = require('react');

module.exports = {
    routes: [{ path: '/torrents', view: 1, Component: React.lazy(() => import('./TorrentsRoute')) }],
    sidebarTabs: [{ id: 'torrents', label: 'Torrents', icon: 'addons', href: '/torrents', after: 'discover', order: 15 }],
    boardRows: [{ id: 'torrents-trending-row', order: 35, Component: React.lazy(() => import('./BoardRow')) }],
    discoverActions: [{ id: 'torrents-link', Component: React.lazy(() => import('./TorrentsDiscoverLink')) }],
    metaDetailsSections: [{ id: 'torrents-releases', order: 25, Component: React.lazy(() => import('./MetaReleasesSection')) }],
    adminTabs: [{ id: 'torrents', label: 'Torrents', order: 25, Component: React.lazy(() => import('./AdminTorrents')) }],
};
