// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "metalfx" (UI): picture upscaler entry in the player's More menu, stats overlay, and Settings.

const React = require('react');

module.exports = {
    playerMenuItems: [{ id: 'metalfx-item', Component: React.lazy(() => import('./MetalFxMenuItem')) }],
    playerOverlays: [{ id: 'metalfx-stats', Component: React.lazy(() => import('./MetalFxStatsOverlay')) }],
    settingsSections: [{ id: 'metalfx', label: 'Picture Upscaler', Component: React.lazy(() => import('./Settings')) }],
};
