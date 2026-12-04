// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "offline": where downloads go. The Mac app's own API when the page runs in it (window.cinemaDesktop.offline),
// else the web browser's (browser/engine.js, kept in the browser's storage), else null (an older app build, or a
// browser that can't keep files). Both have the same shape: add, cancel, open, sync, subscribe, version.

const { desktopOffline } = require('./logic');

function offlineApi() {
    const mac = desktopOffline();
    if (mac) return mac;
    return require('./browser/engine').browserOffline();
}

/** The API when it can also wait for the server and save subtitles (Mac app 0.3.0 and later, and browsers). */
function offlineApiV2() {
    const api = offlineApi();
    return api && api.version >= 2 ? api : null;
}

module.exports = { offlineApi, offlineApiV2 };
