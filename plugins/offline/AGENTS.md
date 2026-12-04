# Plugin `offline`

Download to Mac: buttons that ask the **Mac app** to download titles, to watch them without a connection, and the server
routes that get titles the server does not hold yet. Read docs/plugins.md for the contract; this file is only what is
special here.

- The download itself, the folder, resume, the waiting list and the offline player are the app's:
  `desktop/src-tauri/src/offline.rs` and `desktop/dist/offline.html` (see desktop/README.md, "On this Mac").
- Slots: `metaDownloadActions` (any title page: the movie, the episode open, a season's aired episodes),
  `serverTitleActions` (movie: "Download to Mac"; series: "Download season N"), `serverFileActions` (each file row),
  `navButtons` ("On this Mac", with the number of running downloads).
- Every component renders nothing unless `window.cinemaDesktop.offline` exists (`ui/logic.js` `desktopOffline`); the title
  page button needs its `version >= 2` (app 0.3.0: waiting entries and subtitles). Browsers and older builds show nothing.
- The page sends ids and display text only (`entryFor`, `entriesFromFetch`): never a URL or a path. The app rebuilds the
  address (`/api/downloads/stream/lf_<id>/video.mp4/?direct=1`) from the server it is set up for.
- Server (`server/index.js`, tested in `test/offline.nt.js`):
  - `POST /api/offline/fetch` (profile, not kids): for each video not in the library, search like Sentinel
    (`sentinel.fetchStreams` → quality profile → `sdk.chooseRelease` → `sdk.queueRelease`, audit `offline.grab`), one search
    at a time. Answers each video's state; a video already in the library comes with the entry to download.
  - `GET /api/offline/videos?ids=` (login only: the app has no profile cookie): `library` (+ entry), `server` (+ progress),
    `searching`, `failed` (+ error, kept 6 h) or `none`. The app polls it every minute while titles wait.
  - `GET /api/offline/subtitles/:fileId?langs=` and `/:fileId/:key`: release sidecars first (`server/subs.js`
    `sidecarsFor`, inside `MEDIA_ROOTS` only), then the household's subtitle addons asked with the OpenSubtitles hash.
    Keys are opaque hashes of sources the server found itself; no route fetches an address a client names.
- States arrive through `api.subscribe` (`ui/useOfflineState.js`, one subscription shared by all buttons); `api.sync()`
  on first use also restarts downloads that stopped for an expired sign-in, checks waiting titles and retries subtitles.
- Subtitle languages come from the profile's player setting (`ui/useSubtitlePrefs.js`): that language plus English are
  saved; that language is turned on when playing, or subtitles stay off when the profile has them off.
- The Locked folder (`vault`) is never offered: it is not in the library.
- Tests: `test/offline.spec.js` (jest), `test/offline.nt.js` (node).
