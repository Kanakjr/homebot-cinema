// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "tidy" (UI): Admin > Tidy up.

const React = require('react');

module.exports = {
    adminTabs: [{ id: 'tidy', label: 'Tidy up', order: 20, Component: React.lazy(() => import('./Tidy')) }],
};
