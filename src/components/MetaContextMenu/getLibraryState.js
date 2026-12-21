// Copyright (C) 2017-2026 HomeBot Cinema
// Whether the active profile has saved or watched a title, read from this browser's copy of its library.

const { mergeLibrary } = require('../../../server/profile_library');

const readBucket = (key) => {
    try {
        return JSON.parse(localStorage.getItem(key)); // ssoManager maps the key to the active profile
    } catch (_) {
        return null;
    }
};

function getLibraryState(id) {
    if (!id) return { inLibrary: false, watched: false };
    const rootId = (/tt\d+/.exec(id) || [])[0] || id;
    // a saved title can be in either bucket: the core keeps a library of up to 200 titles entirely in library_recent
    const { library, library_recent: recent } = mergeLibrary({ library: readBucket('library'), library_recent: readBucket('library_recent') }, null);
    const items = { ...(recent && recent.items), ...(library && library.items) };
    const item = items[id] || items[rootId] || items[id.toLowerCase()] || items[rootId.toLowerCase()];
    if (!item) return { inLibrary: false, watched: false };
    const st = item.state || {};
    return {
        inLibrary: !item.removed && !item.temp,
        watched: Boolean(st.flaggedWatched > 0 || st.timesWatched > 0 || (st.duration > 0 && st.timeOffset / st.duration >= 0.9)),
    };
}

module.exports = getLibraryState;
