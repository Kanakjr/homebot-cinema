// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "offline" (UI): download titles to watch without a connection, to the Mac app (window.cinemaDesktop.offline) or,
// in a browser that can keep files, into the browser itself (browser/engine.js; played on /offline.html). ui/api.js picks
// one; every contribution renders nothing when neither is there (older app builds, browsers without OPFS, plain http).

const React = require('react');

module.exports = {
    serverTitleActions: [{ id: 'offline-title', Component: React.lazy(() => import('./TitleButton')) }],
    serverFileActions: [{ id: 'offline-file', Component: React.lazy(() => import('./FileButton')) }],
    navButtons: [{ id: 'offline-nav', order: 12, Component: React.lazy(() => import('./NavButton')) }],
    metaDownloadActions: [{ id: 'offline-meta', Component: React.lazy(() => import('./MetaButton')) }],
    videoRowActions: [{ id: 'offline-episode', Component: React.lazy(() => import('./EpisodeButton')) }],
    videoMenuItems: [{ id: 'offline-episode-menu', Component: React.lazy(() => import('./EpisodeMenuItems')) }],
};
