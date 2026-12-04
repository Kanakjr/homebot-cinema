// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "offline": a short notice at the bottom of the window ("Downloading to this Mac", "The server gets it first...").
// One element on <body>, outside every container, so no parent can clip or move it.

const styles = require('./offline.less');

let el = null;
let timer = null;

function hide() {
    if (el) el.classList.remove(styles['show']);
}

/** Show a notice for a few seconds (a click hides it). */
function toast(text) {
    if (typeof document === 'undefined' || !text) return;
    if (!el) {
        el = document.createElement('div');
        el.className = styles['toast'];
        el.setAttribute('role', 'status');
        el.addEventListener('click', hide);
        document.body.appendChild(el);
    }
    el.textContent = text;
    void el.offsetWidth; // restart the fade-in when a notice replaces another
    el.classList.add(styles['show']);
    clearTimeout(timer);
    timer = setTimeout(hide, 7000);
}

module.exports = { toast };
