// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "companion" (UI): the Home panel button in the player's control bar.

const React = require('react');

module.exports = {
    playerControls: [{ id: 'companion-home', Component: React.lazy(() => import('./HomeControl')) }],
};
