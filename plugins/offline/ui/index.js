// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "offline" (UI): download titles from the server library to the Mac app, to watch without a connection.
// Every contribution renders nothing outside a Mac app build that has the download API (window.cinemaDesktop.offline).

const React = require('react');

module.exports = {
    serverTitleActions: [{ id: 'offline-title', Component: React.lazy(() => import('./TitleButton')) }],
    serverFileActions: [{ id: 'offline-file', Component: React.lazy(() => import('./FileButton')) }],
    navButtons: [{ id: 'offline-nav', order: 12, Component: React.lazy(() => import('./NavButton')) }],
    metaDownloadActions: [{ id: 'offline-meta', Component: React.lazy(() => import('./MetaButton')) }],
};
