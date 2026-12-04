# Plugin `offline`

Offline downloads: buttons that download titles to watch without a connection, either to the **Mac app** or, in any other
browser, **into the browser itself** (like YouTube's downloads), plus the server routes that get titles the server does not
hold yet and make browser-playable copies. Read docs/plugins.md for the contract; this file is only what is special here.

- One API, two back ends (`ui/api.js` `offlineApi()`): the Mac app's `window.cinemaDesktop.offline` when it exists, else the
  browser engine (`ui/browser/engine.js`) when the browser can keep files (secure context, OPFS, IndexedDB, Worker:
  `supported()`). Same calls, states and item ids either way (`lf_<file id>`, `wv_<video id>`; waiting | queued |
  downloading | paused | signin | failed | done), so the buttons do not care which one runs. Words differ: `ui/logic.js`
  `wordsFor(api)` ("On Mac ✓" vs "Downloaded ✓"); the Mac strings must stay as they are.
- Slots: `metaDownloadActions` (any title page: "Download to Mac ▾" for the movie, the episode open, or whole seasons;
  `MetaButton.js`, its menu is core's `Popup` in a portal because the bar's backdrop filter and the interface zoom
  misplace anything `position: fixed`), `videoRowActions` (a round button on each episode of a show's list:
  `EpisodeButton.js`, ⬇ / clock while the server fetches it / progress ring / ✓ / !), `videoMenuItems` (the same in the
  episode's right-click menu, plus "Cancel download": `EpisodeMenuItems.js`), `serverTitleActions` (movie: "Download";
  series: "Download season N"), `serverFileActions` (each file row), `navButtons` ("On this Mac" / "Downloads", with the
  number of running downloads). The title page ones share `useTake.js` (ask the server, add, say what happened in a
  notice: `toast.js`) and `logic.js` `episodeOf` / `episodeView`.
- The page sends ids and display text only (`entryFor`, `entriesFromFetch`): never a URL or a path.

## Mac app
- The download itself, the folder, resume, the waiting list and the offline player are the app's:
  `desktop/src-tauri/src/offline.rs` and `desktop/dist/offline.html` (see desktop/README.md, "On this Mac").
  It rebuilds the address (`/api/downloads/stream/lf_<id>/video.mp4/?direct=1`) from the server it is set up for and
  plays the original file (mpv plays anything). The title page button needs `version >= 2` (app 0.3.0).

## Browser
- `ui/browser/engine.js`: the list (IndexedDB `cinema-offline`: `items`, `blobs` for WebVTT text and posters), the queue
  (one tab works, held by the Web Lock `cinema-offline-runner`; other tabs follow over BroadcastChannel `cinema-offline`),
  waiting titles (polls `/api/offline/videos` every minute). Downloads move only while a Cinema tab is open.
- Per item: `POST /api/offline/browser/:fileId` every 3 s until the server copy is ready (notes "Waiting its turn on the
  server" / "Preparing on the server · N%"), check `canPlayType` for its MIME (HEVC 10-bit needs Safari or a Chrome on a
  Mac with hardware HEVC) and the space left (`navigator.storage.estimate`, 300 MB spare), then the worker
  (`ui/browser/worker.js`, `createSyncAccessHandle` into OPFS `videos/<id>.mp4`) fetches `/file` with
  `Range: bytes=<got>-` and `If-Range: <etag>`; a 200 when resuming means the server copy changed, so it starts over.
  `redirect: 'manual'`, a 401/403 or HTML → `signin`. Then subtitles (`?langs=&embedded=1`, saved as WebVTT, `ui/browser/vtt.js`)
  and the poster. Lost connection: retries with backoff (2 s to 60 s).
- `page/offline.html` + `offline.js` → `/offline.html` (a plugin page, docs/plugins.md): the list, the player (`<video>` +
  `<track>` from saved WebVTT, resume position, next episode). The service worker serves it for every page load when there
  is no connection. Inside the Mac app it opens the app's own downloads instead.
- Safari deletes script-written storage after 7 days without a visit unless Cinema is added to the Dock (File › Add to
  Dock); the page says so and asks for `navigator.storage.persist()`.
- Tests: `test/browser.spec.js` (jest: list model, WebVTT, words). The engine, worker and page were checked by hand in
  Chrome (Playwright, `channel: 'chrome'`): download, cut and resume, identical bytes, subtitles, offline playback.

## Server (`server/index.js`, `server/browser.js`; tests `test/offline.nt.js`, `test/browser.nt.js`)
- `POST /api/offline/fetch` (profile, not kids): for each video not in the library, search like Sentinel
  (`sentinel.fetchStreams` → quality profile → `sdk.chooseRelease` → `sdk.queueRelease`, audit `offline.grab`), one search
  at a time. Answers each video's state; a video already in the library comes with the entry to download.
- `GET /api/offline/videos?ids=` (login only: the app has no profile cookie): `library` (+ entry), `server` (+ progress),
  `searching`, `failed` (+ error, kept 6 h) or `none`. Clients poll it every minute while titles wait.
- `GET /api/offline/subtitles/:fileId?langs=[&embedded=1]` and `/:fileId/:key`: release sidecars first (`server/subs.js`
  `sidecarsFor`, inside `MEDIA_ROOTS` only), then (with `embedded=1`) text tracks extracted from the file, then the
  household's subtitle addons asked with the OpenSubtitles hash. Keys are opaque hashes of sources the server found
  itself; `vtt:` sources are served only from the plugin's `subs/` folder; no route fetches an address a client names.
- `POST /api/offline/browser/:fileId` (login): the browser copy's state, starting it when needed: `preparing` (+ progress,
  queued), `failed` (+ error), `ready` (+ size, etag, mime, subtitles). An MP4/M4V the browser plays is used as it is; an
  MKV/AVI/WebM gets the same twin `.mp4` beside it that core's remux makes (the library skips twins; deleting the
  original deletes it): video copied (`-tag:v hvc1` for HEVC: Safari refuses `hev1`), the first audio track as stereo AAC
  (copied when already AAC/MP3), `+faststart`; text subtitles extracted as WebVTT into the plugin data folder in the
  same ffmpeg pass. One job at a time; waits while core is remuxing the same file. A video codec browsers can't play
  (not H.264/HEVC/AV1/VP9) fails with "The Mac app can".
- `GET /api/offline/browser/:fileId/file` (login): the copy, with Range/If-Range and a strong ETag (`"<size>-<mtime>"`),
  `Cache-Control: private, no-store`; no `.mp4` in the path so Cloudflare does not cache it.
- Table `offline_twins`: twins this plugin made. A sweep (every 6 h) deletes those unused for 7 days (only when the
  original is still beside them), and extracted subtitles unused for 60 days. A twin core made that browsers cannot play
  (hev1, AC3 audio) is rewritten in place but stays core's: never in the table, never swept.
- Subtitle languages come from the profile's player setting (`ui/useSubtitlePrefs.js`): that language plus English are
  saved; that language is turned on when playing, or subtitles stay off when the profile has them off.
- The Locked folder (`vault`) is never offered: it is not in the library.
- Tests: `test/offline.spec.js`, `test/browser.spec.js` (jest), `test/offline.nt.js`, `test/browser.nt.js` (node).
