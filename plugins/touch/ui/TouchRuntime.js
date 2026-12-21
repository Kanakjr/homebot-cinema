// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "touch": sets data-touch on <html> and turns touch long-presses into contextmenu events
// so existing poster-card and episode menus work on iPadOS and touch screens without duplicating them.

const React = require('react');
const { EVENT_NAME, loadTouchPref, resolveTouchMode } = require('./detect');
const { onLongPress } = require('./longPress');
require('./touch.less');

const LONG_PRESS_TARGET = [
    '[class*="video-container"]',
    '[class*="meta-item-container"]',
    'a[href*="#/detail/"]',
].join(',');

function applyTouchAttr(enabled) {
    if (typeof document === 'undefined' || !document.documentElement) return;
    if (enabled) {
        document.documentElement.dataset.touch = 'true';
    } else {
        delete document.documentElement.dataset.touch;
    }
}

const TouchRuntime = () => {
    const [enabled, setEnabled] = React.useState(() => resolveTouchMode(loadTouchPref()));

    React.useEffect(() => {
        const refresh = () => {
            const next = resolveTouchMode(loadTouchPref());
            setEnabled(next);
            applyTouchAttr(next);
        };
        refresh();

        const onPref = () => refresh();
        window.addEventListener(EVENT_NAME, onPref);

        let mql = null;
        if (typeof window.matchMedia === 'function') {
            mql = window.matchMedia('(pointer: coarse)');
            if (typeof mql.addEventListener === 'function') mql.addEventListener('change', onPref);
            else if (typeof mql.addListener === 'function') mql.addListener(onPref);
        }

        return () => {
            window.removeEventListener(EVENT_NAME, onPref);
            if (mql) {
                if (typeof mql.removeEventListener === 'function') mql.removeEventListener('change', onPref);
                else if (typeof mql.removeListener === 'function') mql.removeListener(onPref);
            }
        };
    }, []);

    React.useEffect(() => {
        if (!enabled) return undefined;

        let suppressNextClick = false;
        const detach = onLongPress(document, (e) => {
            const target = e.target;
            if (!target || typeof target.closest !== 'function') return;
            if (target.closest('input, textarea, select, [contenteditable="true"]')) return;
            const host = target.closest(LONG_PRESS_TARGET);
            if (!host) return;
            suppressNextClick = true;
            setTimeout(() => { suppressNextClick = false; }, 600);
            const ev = new MouseEvent('contextmenu', {
                bubbles: true,
                cancelable: true,
                clientX: e.clientX,
                clientY: e.clientY,
                view: window,
            });
            target.dispatchEvent(ev);
        });

        const onClickCapture = (e) => {
            if (!suppressNextClick) return;
            suppressNextClick = false;
            e.preventDefault();
            e.stopPropagation();
        };
        document.addEventListener('click', onClickCapture, true);

        return () => {
            detach();
            document.removeEventListener('click', onClickCapture, true);
        };
    }, [enabled]);

    return null;
};

module.exports = TouchRuntime;
