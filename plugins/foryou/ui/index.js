// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "foryou" (UI): Top Picks row on Home, For You tab in left sidebar below Discover, #/foryou page, and title feedback bar.

const React = require('react');

module.exports = {
    boardRows: [{ id: 'foryou-board', order: 10, Component: React.lazy(() => import('./BoardRows')) }],
    sidebarTabs: [{ id: 'foryou', label: 'For You', icon: 'heart', href: '/foryou', after: 'discover', order: 10 }],
    routes: [{ path: '/foryou', view: 1, Component: React.lazy(() => import('./ForYouRoute')) }],
    metaDetailsSections: [{ id: 'foryou-feedback', order: 5, Component: React.lazy(() => import('./TitleFeedback')) }],
};
