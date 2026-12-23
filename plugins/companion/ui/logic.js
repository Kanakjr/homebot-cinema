// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "companion": pure helpers for the Home panel.

/** The line under the switch: what will happen to the lights on the next play or pause. */
function statusLine(home) {
    if (!home.auto) return 'Off: play and pause leave the lights alone';
    if (home.hold === 'level') return 'Holding your brightness until you stop watching';
    const held = home.scenes.find((s) => s.id === home.hold);
    if (held) return `Holding ${held.name} until you stop watching`;
    return 'Dims on play, a little brighter on pause';
}

module.exports = { statusLine };
