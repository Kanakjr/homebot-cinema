# Plugin `touch`

UI-only plugin providing touch mode for the iPad app (`window.cinemaNative.platform === 'ipados'`) and coarse-pointer devices (`(pointer: coarse)`). Read `docs/plugins.md` for the plugin contract.

- **Never affects desktop browsers, the Mac app, or Android TV/mouse**: every CSS rule is strictly scoped under `:root[data-touch='true']`, and runtime listeners exit early unless touch mode is enabled.
- **Per-profile setting** (`Settings > Touch mode`): `auto` (default), `on`, or `off`, stored per SSO scope in `localStorage` (`cinema.touchMode.v1`).
- **Detection**: `ui/detect.js` (`isIpadApp`, `isCoarsePointer`, `resolveTouchMode`).
- **Long press**: `ui/longPress.js` (`onLongPress`, 500 ms, 10 px slop). Dispatches a synthetic `contextmenu` event on episode rows and poster cards so existing context menus open on touch.
- **Player gestures** (`ui/PlayerGestures.js`, slot `playerOverlays`): active only when `data-touch='true'` and no menu is open. Single tap toggles controls; double tap left/right thirds seeks ±10 s; horizontal pan scrubs with time bubble; vertical pan adjusts brightness (left) and volume (right) via `ipad-brightness` / `ipad-volume` on iPadOS; pinch toggles `panscan` (fit/fill); swipe down from top third leaves the player.
- **Tests**: `test/touch.spec.js` (Jest, `pnpm test`).
