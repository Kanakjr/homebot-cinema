// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "touch": long-press pointer helper (section 7.3).
// Plugins cannot import each other; copy this small helper if another plugin needs it.

function onLongPress(el, cb, { ms = 500, slop = 10 } = {}) {
    let t = null;
    let x0 = 0;
    let y0 = 0;
    const clear = () => {
        if (t !== null) {
            clearTimeout(t);
            t = null;
        }
    };
    const onDown = (e) => {
        if (e.pointerType !== 'touch') return;
        clear();
        x0 = e.clientX;
        y0 = e.clientY;
        t = setTimeout(() => {
            t = null;
            cb(e);
        }, ms);
    };
    const onMove = (e) => {
        if (t !== null && (Math.abs(e.clientX - x0) > slop || Math.abs(e.clientY - y0) > slop)) {
            clear();
        }
    };
    el.addEventListener('pointerdown', onDown);
    el.addEventListener('pointermove', onMove);
    ['pointerup', 'pointercancel', 'pointerleave'].forEach((n) => el.addEventListener(n, clear));
    return () => {
        clear();
        el.removeEventListener('pointerdown', onDown);
        el.removeEventListener('pointermove', onMove);
        ['pointerup', 'pointercancel', 'pointerleave'].forEach((n) => el.removeEventListener(n, clear));
    };
}

module.exports = { onLongPress };
