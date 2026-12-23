// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "metalfx" (UI): picture upscaler button in the player's control bar, its panel, and Settings.

const React = require('react');

module.exports = {
    playerControls: [{ id: 'metalfx-button', Component: React.lazy(() => import('./MetalFxButton')) }],
    playerOverlays: [{ id: 'metalfx-stats', Component: React.lazy(() => import('./MetalFxStatsOverlay')) }],
    settingsSections: [{ id: 'metalfx', label: 'Picture Upscaler', Component: React.lazy(() => import('./Settings')) }],
};
