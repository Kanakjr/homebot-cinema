# Plugin `offline`

Download to Mac: buttons that ask the **Mac app** to download library files, to watch them without a connection. Read
docs/plugins.md for the contract; this file is only what is special here.

- UI only (`server: null`). The download itself, the folder, resume and the offline player are the app's:
  `desktop/src-tauri/src/offline.rs` and `desktop/dist/offline.html` (see desktop/README.md, "On this Mac").
- Slots: `serverTitleActions` (movie: "Download to Mac"; series: "Download season N"), `serverFileActions` (each file
  row), `navButtons` ("On this Mac", with the number of running downloads).
- Every component renders nothing unless `window.cinemaDesktop.offline` exists (`ui/logic.js` `desktopOffline`). The app's
  shell shim defines it, and only builds that can download do, so browsers and older app builds show no dead buttons.
- The page sends ids and display text only (`entryFor`): never a URL or a path. The app rebuilds the address
  (`/api/downloads/stream/lf_<id>/video.mp4/?direct=1`) from the server it is set up for.
- States arrive through `api.subscribe` (`ui/useOfflineState.js`, one subscription shared by all buttons); `api.sync()`
  on first use also restarts downloads that stopped for an expired sign-in.
- Only files already on the server can be downloaded. The Locked folder (`vault`) is never offered: it is not in the library.
- Tests: `test/offline.spec.js` (jest).
