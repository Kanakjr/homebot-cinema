// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "offline": the Mac app's download states, shared by every button on screen (one subscription to the app).

const React = require('react');
const { desktopOffline } = require('./logic');

let snapshot = {};
const listeners = new Set();
let attached = false;

function attach() {
    const api = desktopOffline();
    if (attached || !api) return;
    attached = true;
    api.subscribe((msg) => {
        const next = {};
        ((msg && msg.items) || []).forEach((i) => { next[i.id] = i; });
        snapshot = next;
        listeners.forEach((fn) => fn(snapshot));
    });
    // ask for the current list (this also restarts downloads that were waiting for a fresh sign-in)
    api.sync();
}

/** { 'lf_<file id>': { state, bytes, size, error } } for every download on this Mac. */
function useOfflineState() {
    const [state, setState] = React.useState(snapshot);
    React.useEffect(() => {
        attach();
        listeners.add(setState);
        setState(snapshot);
        return () => { listeners.delete(setState); };
    }, []);
    return state;
}

module.exports = { useOfflineState };
