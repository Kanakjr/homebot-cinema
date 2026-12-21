// Copyright (C) 2017-2026 HomeBot Cinema

const React = require('react');

const TouchRuntime = React.lazy(() => import('./TouchRuntime'));
const PlayerGestures = React.lazy(() => import('./PlayerGestures'));
const IpadPlaybackMenuItems = React.lazy(() => import('./IpadPlaybackMenuItems'));
const Settings = React.lazy(() => import('./Settings'));

module.exports = {
    appOverlays: [
        { id: 'touch-runtime', Component: TouchRuntime },
    ],
    playerOverlays: [
        { id: 'touch-gestures', Component: PlayerGestures },
    ],
    playerMenuItems: [
        { id: 'ipad-playback-controls', Component: IpadPlaybackMenuItems },
    ],
    settingsSections: [
        { id: 'touch', label: 'Touch mode', Component: Settings },
    ],
};
