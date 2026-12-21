# HomeBot Cinema for iPad: build plan and spec

> **Audience:** a coding agent that will build this app step by step.
> **Repo:** `homebot-cinema` (the folder `~/HomeServer/Apps/cinema` on the Mac mini).
> **Put this file at:** `docs/ipad-app-plan.md` in the repo.
> **Written:** 2026-12-20, against desktop app v0.3.1 (`desktop/`), plugin `offline` v0.3.0.

Read this whole file before writing code. Then do the phases in order (section 12). Each phase ends with
acceptance checks. Do not start a phase until the previous one passes its checks.

---

## 0. How to use this document (rules for the agent)

1. **Read these repo files first, in this order.** They are short and they are the source of truth:
   - `AGENTS.md` (hard rules, layout, commands)
   - `desktop/README.md` (what the Mac app does)
   - `docs/native-apps.md` (native app design)
   - `docs/plugins.md` (plugin contract)
   - `plugins/offline/AGENTS.md`, `plugins/remote/AGENTS.md`, `plugins/controllers/AGENTS.md`, `plugins/metalfx/AGENTS.md`
   - `desktop/src-tauri/src/shell_shim.js` and `desktop/src-tauri/src/shell.rs` (the bridge you must copy)
   - `desktop/src-tauri/src/offline.rs`, `home.rs`, `server.rs`, `nowplaying.rs`, `gamepad.rs`
2. **The Mac app is the reference implementation.** When this plan says "same as the Mac", open the named Rust
   file and port its logic line by line to Swift, including its tests.
3. **Never change behaviour of the web UI for other clients** (browser, Mac app, Android). Every web change must be
   gated on the iPad being detected (section 7.1).
4. **Follow every hard rule in `AGENTS.md`.** The most important ones for this work:
   - No secrets in git: no `.env`, no API keys, no Cloudflare tokens or AUD, nothing from `data/`.
   - No stream sources in git: no scraper or indexer URLs, no release-group names.
   - Plugin boundaries: core never imports `plugins/*`; plugins never import each other.
   - Every edit to an upstream stremio-web file is listed in `docs/upstream-touchpoints.md`.
   - Every backend change comes with a `*.nt.js` test. Run `pnpm test`, `pnpm test:server`, `pnpm lint`: all green.
   - Never use `window.confirm`, `window.prompt` or `window.alert`. Use `confirmDialog` / `promptDialog` from
     `src/common/dialogs.js`.
   - Deploying the server restarts it (about 10 s outage): tell the user before any deploy. Do not touch Transmission.
5. **Never log** stream URLs with tokens, the `CF_Authorization` cookie, or any `Cookie` header. Redact like
   `redact()` in `shell.rs`.
6. **When something in this plan is marked VERIFY**, check it (docs, a quick spike) before building on it, and
   write what you found into section 15 of this file.
7. **When stuck**, stop and write the question into section 15 ("Open questions"). Do not guess security rules.

---

## 1. Goal

Build a native iPad app that does **everything the Mac app does**, with an interface made for touch.

- Same server, same web UI, same plugins, same profiles. No iPad-only server.
- Direct play of files as stored (HEVC, AV1, MKV, many audio tracks, embedded subtitles) without server transcode.
- Offline downloads for travel ("On this iPad"), working with no connection.
- Touch-first: 44 pt tap targets, gestures in the player, long-press instead of right-click and hover.
- iPad extras: Picture in Picture, AirPlay, background downloads, Split View / Stage Manager, Files app access.

**Out of scope for v1:** iPhone layout, Apple TV app, App Store release.

---

## 2. Architecture (decided)

**A native SwiftUI app that hosts the server's web UI in a `WKWebView`, with native video drawn underneath a
transparent web view.** This is the same design as the Mac app, with Swift in place of Tauri/Rust.

```
+--------------------------------------------------------------+
|  SwiftUI shell (App, scenes, setup sheet, menus, settings)   |
|                                                              |
|  +--------------------------------------------------------+  |
|  | WKWebView (transparent)  loads https://<server>/       |  |
|  |   injected at document start: ipad_shim.js             |  |
|  |   - window.chrome.webview  (shell protocol)            |  |
|  |   - window.qt = {}         (skip server transcode)     |  |
|  |   - window.cinemaDesktop.offline (version 2)           |  |
|  |   - window.cinemaNative = { platform: 'ipados', ... }  |  |
|  |   - gamepad_shim.js (copied unchanged)                 |  |
|  +-------------------------^------------------------------+  |
|          JSON messages     |  window.__shellDispatch(json)   |
|  +-------------------------v------------------------------+  |
|  | ShellBridge (WKScriptMessageHandler "shell")           |  |
|  +----+-------------+-------------+-------------+---------+  |
|       |             |             |             |            |
|  PlayerEngine  OfflineStore  NowPlaying   GamepadBridge      |
|  (mpv | AVPlayer) (URLSession   (MPNowPlaying (GameController)|
|   video view       background)   InfoCenter)                 |
|   BELOW the web view                                         |
+--------------------------------------------------------------+
```

Why not the alternatives (do not reopen this):

| Option | Rejected because |
|---|---|
| Tauri 2 iOS target | Native video under the iOS web view, PiP, AirPlay and background downloads all need Swift anyway |
| PWA only | No direct play, no MKV, Safari deletes offline storage after 7 days without a visit, no background downloads |
| Fully native SwiftUI UI | Rewrites every route and all 18 plugins; parity lost |

**Minimum OS:** iPadOS 17.0. Use iPadOS 26 APIs (menu bar, free-form windows) behind `if #available(iOS 26, *)`.
**Language:** Swift 5.10+ (Swift 6 language mode optional), SwiftUI + UIKit where needed. Xcode 16 or later.
**Port, do not link, the Rust code.** The Rust files are small rule sets; rewrite them in Swift with the same tests.

---

## 3. Folder layout to create

Create a new top-level folder `ipad/` (beside `desktop/` and `android/`):

```
ipad/
  README.md                         # how to build, run, sign; mirror desktop/README.md structure
  HomeBotCinema.xcodeproj           # or a Tuist/XcodeGen spec; see 3.1
  project.yml                       # XcodeGen spec (preferred, so the project file is generated, not hand-edited)
  Config/
    Base.xcconfig                   # CINEMA_ORIGIN, CINEMA_LOCAL_ORIGIN (empty by default)
    Private.xcconfig.example        # template for a household build (real one is gitignored)
  HomeBotCinema/
    App/
      HomeBotCinemaApp.swift        # @main, scenes, menu commands
      SceneRoot.swift               # decides: setup sheet / web UI / offline library
      AppState.swift                # ObservableObject: server, home mode, sign-in state
    Server/
      ServerConfig.swift            # port of server.rs (normalize, validate, isPrivateHost, load/save)
      SetupView.swift               # first-run sheet (port of desktop/dist/setup.html)
      HomeMode.swift                # port of home.rs (Health state machine, watcher, probes)
      AccessCookie.swift            # read/copy CF_Authorization, token TTL from the JWT
    Web/
      CinemaWebView.swift           # UIViewRepresentable wrapping WKWebView
      WebViewCoordinator.swift      # navigation policy, UI delegate (alert/confirm handlers), downloads policy
      ShellBridge.swift             # port of shell.rs: message routing, allow-lists, init, emit
      Scripts/
        ipad_shim.js                # port of shell_shim.js (section 5.2)
        gamepad_shim.js             # COPY of desktop/src-tauri/src/gamepad_shim.js (keep in sync, see 3.2)
    Player/
      PlayerEngine.swift            # protocol both engines implement (section 6.2)
      MPVEngine.swift               # libmpv wrapper
      AVEngine.swift                # AVPlayer wrapper that speaks mpv property names
      EngineChooser.swift           # picks AVPlayer / mpv / HLS (section 6.4)
      VideoHostView.swift           # UIView placed BELOW the web view; hosts the active engine's layer
      PiPController.swift
      PropertyCoalescer.swift       # 250 ms trailing-edge throttle for time-pos / demuxer-cache-time
    Offline/
      OfflineItem.swift             # port of struct Item + enum State (Codable, same JSON keys)
      OfflineStore.swift            # library.json, add/cancel/sync, place(), apply_poll(), pump()
      DownloadManager.swift         # background URLSession, resume, decide() port
      OfflineRules.swift            # pure functions: safeComponent, relativePath, decide, backoff, pollVerdict,
                                    #   resumeAt, subName, subExt, videoIdOk ... (all unit-tested)
      SubtitleFetcher.swift
      OfflineLibraryView.swift      # SwiftUI "On this iPad" list (port of desktop/dist/offline.html)
      OfflinePlayerView.swift       # plays a downloaded file with the same engines
    System/
      NowPlaying.swift              # port of nowplaying.rs
      GamepadBridge.swift           # port of gamepad.rs (+ gamepad_bridge.m logic)
      KeyCommands.swift             # UIKeyCommand list
      Notifications.swift           # local notifications for "sign-in needed", "download done"
    Resources/
      Assets.xcassets               # app icon from assets/brand (run scripts/brand/build.js first)
      Info.plist
      HomeBotCinema.entitlements
      Licenses/                     # mpv, FFmpeg, libass ... licence texts (GPL/LGPL requirement)
  HomeBotCinemaTests/
    ServerConfigTests.swift         # port of server.rs tests
    HomeModeTests.swift             # port of home.rs tests
    OfflineRulesTests.swift         # port of offline.rs tests
    ShellBridgeTests.swift          # allow-lists, loadfile validation, direct-play rewrite
    AVEnginePropertyTests.swift
  scripts/
    build-ipad.sh                   # xcodebuild archive + export (Ad Hoc / Development)
    sync-shims.sh                   # copies gamepad_shim.js from desktop/, fails CI if they differ
```

### 3.1 Project generation
Use **XcodeGen** (`brew install xcodegen`, then `xcodegen generate` in `ipad/`). Commit `project.yml`; you may also
commit the generated `.xcodeproj`, but always regenerate it from `project.yml` rather than editing it by hand.

### 3.2 Shared JS
`gamepad_shim.js` must stay identical to the desktop copy. `ipad/scripts/sync-shims.sh` copies it and is run in CI;
it exits non-zero if the two files differ.

### 3.3 Gitignore
Add to `.gitignore`: `ipad/Config/Private.xcconfig`, `ipad/build/`, `ipad/DerivedData/`, `*.ipa`, `*.xcuserstate`,
`ipad/**/xcuserdata/`.

---

## 4. Server address, sign-in and home mode

### 4.1 `ServerConfig.swift` (port of `desktop/src-tauri/src/server.rs`)

```swift
struct ServerConfig: Codable, Equatable {
    var `public`: String   // e.g. https://cinema.example.com
    var local: String      // "" or e.g. http://192.168.1.20:3002
}
```

Rules (copy exactly; port the Rust tests `addresses` and `local_must_be_private` as XCTest):

- `normalize(input, allowEmpty)`:
  - trim; empty -> error "Enter your server's address." unless `allowEmpty` (then return "").
  - no `://` -> prefix `https://`.
  - must parse as a URL with a host, else error.
  - scheme `https` OK; scheme `http` OK **only if** `isPrivateHost(host)`; else error
    "Use https:// for addresses outside your home network."; other schemes error.
  - return the origin only: `scheme://host[:port]` (drop path, query, fragment).
- `isPrivateHost(host)`: `localhost`, `*.local`, `127.*`, `10.*`, `192.168.*`, `172.16.*`–`172.31.*`.
- `validate(public, local)`: normalize both; local must be private, else error
  "The home-network address must be a local one (localhost, 192.168.x.x, 10.x.x.x…)."; if local == public, clear local.
- Store as JSON in Application Support: `server.json`. (Not secret, so not Keychain.)
- Build-time defaults: `CINEMA_ORIGIN` and `CINEMA_LOCAL_ORIGIN` from `Config/*.xcconfig` -> Info.plist keys
  `CinemaOrigin`, `CinemaLocalOrigin`. If `CinemaOrigin` is set and non-placeholder, skip the setup sheet.
  The placeholder `https://cinema.example.com` means "show setup" (same as the Mac).

### 4.2 Setup sheet (`SetupView.swift`)
Port `desktop/dist/setup.html`: two fields (server address, optional home-network address), a **Connect** button,
inline validation errors from `validate()`. Before saving, check reachability (any HTTP answer from `GET /api/me`
counts; 401 is fine). Explain on this screen: "The app will ask to find devices on your local network. Allow it so
the app can use your home address."

Reachable from: first launch; Settings › Server; menu bar **Server › Change Server…**; the "can't reach server" screen.

### 4.3 Sign-in
- Cloudflare Access sign-in happens inside the WKWebView, exactly like a browser. Nothing native to build.
- Use `WKWebsiteDataStore.default()` (persistent) so sign-in survives restarts.
- `AccessCookie.current(for origin)`: read `CF_Authorization` from `webView.configuration.websiteDataStore.httpCookieStore`.
  Re-read it **before every native request** (player load, download attempt, poll). Never cache it longer than one request.
- `AccessCookie.ttl(token)`: decode the JWT payload (base64url middle part), read `exp`, return seconds left
  (port `token_ttl` in `home.rs`). A token with under 60 s left counts as expired.
- Observe cookie changes with `WKHTTPCookieStoreObserver` and push the new value into running download tasks (4.5, 8.5).

### 4.4 Home mode (`HomeMode.swift`, port of `desktop/src-tauri/src/home.rs`)
Read `home.rs` fully; port it. Constants (copy exactly):

| Name | Value |
|---|---|
| `START_CONNECT` | 400 ms (start-up check) |
| `PROBE_CONNECT` | 1500 ms (watcher probe) |
| probe interval | every 3 s |
| `LEAVE_AFTER_FAILS` | 3 failed probes in a row |
| `RETURN_AFTER_OKS` | 2 good probes in a row |
| `FIRST_COOLDOWN` | 60 s, doubles on each fallback |
| `MAX_COOLDOWN` | 20 min |
| `STABLE_RESET` | 10 min on local without fallback resets the cooldown |
| min time between switches | 10 s |

- Probe = `GET /api/me` on the local origin; any HTTP status = up. Use `URLSession` with
  `timeoutIntervalForRequest = 1.5`, `.reloadIgnoringLocalCacheData`, no cookies.
- Port `struct Health` and its methods `localProbe`, `leftLocal`, `publicProbe` exactly, plus the Rust tests
  (`single_slow_probes_never_leave_local`, `a_server_that_stays_down_is_left`,
  `coming_back_waits_for_steady_probes_and_the_cooldown`, `cooldown_grows_while_flapping_and_resets_when_stable`,
  `switches_keep_the_page`). Inject a clock so tests do not sleep.
- `samePageAt(origin, current)`: keep path, query and `#fragment` (the route); `/cdn-cgi/...` maps to the root.
- **Never switch while video is playing** (`PlayerEngine.isPlaying`).
- **Sign-in hand-over** (the hard part, see the module comment in `home.rs`): the server only checks the token, not the
  address. After sign-in on the public origin, give the token to the local origin by running in the **local page**:
  `document.cookie = "CF_Authorization=<token>; path=/; SameSite=Lax; Max-Age=<ttl>"` then reload. First delete any old
  `CF_Authorization` cookie for the local host from the cookie store. Try at most 2 times per page load; after that,
  stay on the public origin for this run ("gave up").
- **Sign-out**: if the local page navigates to `/cdn-cgi/...`, delete the local cookie and navigate to the same path
  on the public origin.
- VERIFY on iPad: that WKWebView on iOS has the same cookie behaviour for IP hosts as on macOS (the `document.cookie`
  route). If not, fall back to injecting the cookie with `WKUserScript` at document start for the local origin only.

### 4.5 Required Info.plist / ATS keys
```xml
<key>NSLocalNetworkUsageDescription</key>
<string>HomeBot Cinema uses your home network to stream directly from your server when you are at home.</string>
<key>NSAppTransportSecurity</key>
<dict>
  <key>NSAllowsLocalNetworking</key><true/>
</dict>
```
Do **not** add `NSAllowsArbitraryLoads`. Plain `http` is only for private hosts (`validate()` already enforces this).

### 4.6 Start-up decision (`SceneRoot.swift`)
1. No valid server config -> setup sheet.
2. Probe the public origin (and local, if set) with `START_CONNECT`.
3. Local up -> load local; else public up -> load public; else **open On this iPad** (offline library) with a banner
   "Can't reach your server. Showing downloads on this iPad." and a Retry button.

---

## 5. The shell bridge (web UI <-> native)

The web player already speaks the **Stremio v5 shell protocol** (`src/common/Platform/shell/useShell.ts`, and
stremio-video's `ShellVideo`). The Mac app implements it in `shell_shim.js` + `shell.rs`. The iPad app must implement
**the same protocol, message for message**. If you match it, the web player, the `offline` plugin, `metalfx`,
`controllers` and `remote` work with no web changes.

### 5.1 Transport

- Page -> native: `window.chrome.webview.postMessage(string)` -> shim -> `window.webkit.messageHandlers.shell.postMessage(string)`.
- Native -> page: `webView.evaluateJavaScript("window.__shellDispatch && window.__shellDispatch(<JSON string literal>)")`.
  Build the literal with `JSONSerialization` of the **string** (double-encoded, like `dispatch_raw` in `shell.rs`).
- Register the handler **only for the configured origins** (public and local). In
  `userContentController(_:didReceive:)` check `message.frameInfo.isMainFrame` and that
  `message.frameInfo.securityOrigin` matches the public or local origin. Drop everything else silently.
- All `evaluateJavaScript` calls on the main thread. All mpv calls **off** the main thread except rendering
  (same threading rule as `shell.rs`).

### 5.2 `ipad_shim.js` (port of `shell_shim.js`)

Inject with `WKUserScript(source:, injectionTime: .atDocumentStart, forMainFrameOnly: true)`. It must run before the
page's scripts because `useShell.ts` reads `chrome.webview` once at import.

Copy `shell_shim.js` and change only:

1. `send(msg)` posts to `window.webkit.messageHandlers.shell.postMessage(msg)` instead of Tauri `invoke`.
2. `document.documentElement.dataset.shell = 'ipados'` (the Mac sets `'macos'`).
3. Add, before anything else:
   ```js
   window.cinemaNative = {
       platform: 'ipados',
       version: 1,                // bump when the bridge changes
       features: { pip: true, airplay: true, backgroundDownloads: true, metalfx: false } // set metalfx from native
   };
   ```
   Native fills `features.metalfx` by string-replacing a placeholder before injecting.
4. Keep: `window.qt = {}` (makes the player skip the server probe and transcode), the `chrome.webview` object,
   `window.cinemaDesktop.offline` (version **2**, same methods), `window.__cinemaOfflineDispatch`,
   `formatAudioTrack`, `formatSubTrack`, `window.__shellDispatch`.
5. Replace the `contextmenu` blocker with one that also cancels the iOS long-press callout on non-input elements:
   add CSS via the shim: `:root[data-shell='ipados'] *:not(input):not(textarea){ -webkit-touch-callout: none; }`.
   Long-press menus are provided by the web UI touch plugin (section 7).

### 5.3 Message format

Every message is a JSON string `{ "id": 0, "type": <int>, "args"?: [...], "data"?: {...} }`.

**Page -> native**

| `type` | Meaning | Native action |
|---|---|---|
| 3 | init | Reply with the init message (5.5), then send the window state (5.7) |
| 6 | invoke | `args[0]` = method name, rest = arguments. Route by method (5.4) |
| anything else | | Log "unhandled message type" (no payload) and ignore |

**Native -> page**

| Shape | When |
|---|---|
| `{id:0,type:3,data:{transport:{properties:[...]}}}` | answer to init |
| `{id:0,type:1,args:["mpv-prop-change",{name,data}]}` | an observed property changed |
| `{id:0,type:1,args:["mpv-event-ended",{reason,...}]}` | playback ended |
| `{id:0,type:1,args:["win-visibility-changed",{visible,visibility,isFullscreen}]}` | window state |
| `{id:0,type:1,args:["win-state-changed",{state}]}` | window state |
| `{id:0,type:1,args:["media-key","play-pause"\|"play"\|"pause"\|"next-track"]}` | Now Playing / keyboard / controller |
| `{id:0,type:1,args:["metalfx-status-changed",{...}]}` | MetalFX status |
| `{id:0,type:1,args:["gpu-video-processing-changed",{enabled}]}` | MetalFX toggled |

**Never send `media.status` to the page.** The page treats it as a play/pause request.

### 5.4 Methods (page -> native, `type: 6`)

| Method | Arguments | Native action |
|---|---|---|
| `mpv-command` | `[["loadfile", url, "replace"?, "-1"?, "start=+N"?]]` or `[["stop"]]` | See 5.6. Refuse anything else |
| `mpv-set-prop` | `[[name, value]]` | Only names in the allow-list (5.6). `vo` ignored. `hwdec`: `"no"` -> software, anything else -> hardware (`videotoolbox`) |
| `mpv-observe-prop` | `[name]` | Start observing (once per name). If already observed, immediately re-send the cached last value |
| `win-set-visibility` | `[{fullscreen: bool}]` | iPad: hide/show the status bar and home indicator (`prefersStatusBarHidden`, `prefersHomeIndicatorAutoHidden`), then send window state |
| `offline-add` | `[{items:[...]}]` | `OfflineStore.add(fromPage:)` (8.3) |
| `offline-sync` | `[]` or `[{}]` | `OfflineStore.syncFromPage()`: emit the list, poll soon, resume `signin` items |
| `offline-cancel` | `[{id}]` | `OfflineStore.cancel(id:)` |
| `offline-open` | `[]` | Present the On this iPad view |
| `media.metadata` | `[{title, artist?, artUrl?}]` | `NowPlaying.setMetadata` |
| `metalfx-set-upscale`, `mpv-set-gpu-video-processing` | `[bool or "true"/"1"/"yes"]` | Toggle MetalFX (11.6); emit both status events |
| `metalfx-get-status` | `[]` | Emit `metalfx-status-changed` |
| `app-ready` | | Log only |
| `quit` | | Ignore on iPad (apps do not quit themselves) |
| `media.status`, `win-set-interface-scale`, `autoupdater-notif-clicked`, `pick-cache-directory` | | Accept and ignore |
| anything else | | Log method name only, ignore |

### 5.5 Init answer
```json
{"id":0,"type":3,"data":{"transport":{"properties":[
  [0,"shellVersion",[],"5.0.0"],
  [1,"gpuVideoProcessing",[],"false"],
  [2,"metalfx",[],"false"],
  [3,"nativeAssSubtitles",[],"false"],
  [4,"cacheDirectoryPicker",[],"false"],
  [5,"nativeInterfaceScale",[],"false"]
]}}}
```
Set `gpuVideoProcessing` and `metalfx` to `"true"` only when MetalFX is supported on this device (11.6).

### 5.6 Playback commands: validation (security, copy exactly)

The page is **remote content**. Treat every argument as hostile.

- `stop` only with no other arguments -> `engine.stop()`, clear transient cached properties
  (`path, duration, time-pos, demuxer-cache-time, paused-for-cache, seeking, eof-reached, video-params, track-list,
  metadata, aid, vid, sid`).
- `loadfile`:
  - `url` must parse with scheme `http` or `https` and a host. Otherwise refuse.
  - Remaining args may only be `"replace"`, `"-1"`, or `start=+<digits>`. At most 5 elements total. Otherwise refuse.
  - **Direct-play rewrite** (port `direct_play_url`): if the URL is **same origin as the current page** and its path
    starts with `/api/downloads/stream/` and it has no `direct` query: add a trailing `/` to the path if missing, then
    append `direct=1`. (Cloudflare drops the query on paths ending in `.mp4` unless the path ends with `/`.)
  - **Auth header** (port `set_auth_header`): only when the stream URL is same origin as the page, send
    `Cookie: CF_Authorization=<value>` with the media request. For any other host send **no** cookie.
    - mpv: set property `http-header-fields` to that header (or empty string).
    - AVPlayer: `AVURLAsset(url:, options: ["AVURLAssetHTTPHeaderFieldsKey": ["Cookie": "..."]])`.
      (VERIFY: this key is not formally public API; if you avoid it, use an `AVAssetResourceLoaderDelegate` with a
      custom scheme that proxies requests and adds the header.)
  - Record `loadedAt` for a start-latency log line (host only, no path).
- `mpv-set-prop` allow-list (anything else refused):
  `sub-ass-override, hwdec, vo, osc, input-default-bindings, input-vo-keyboard, pause, speed, aid, sid, mute, volume,
  time-pos, keepaspect, panscan, sub-ass-force-margins, sub-scale, sub-pos, sub-delay, sub-color, sub-back-color,
  sub-border-color`.
- mpv start options (copy from `main.rs`): `idle=yes`, `keep-open=no`, `osc=no`, `input-default-bindings=no`,
  `input-vo-keyboard=no`, `msg-level=all=warn`, `ytdl=no`, `load-scripts=no`. **Never set `log-file`** (it would
  record the Cookie header). Hardware decode: `hwdec=videotoolbox`.

### 5.7 Window state events
Port `window_state_changed`. On iPad map: scene in background -> `visible:false, visibility:0`;
foreground + player fullscreen requested -> `visibility:5, isFullscreen:true`; otherwise `visibility:2`.
Send `win-state-changed {state: 9}` when not visible, else `{state: 0}`. Send only when the triple
(fullscreen, minimized, visible) changes.

### 5.8 Property events (native -> page)
Port the event loop in `shell.rs` (`spawn_event_loop`):

- Always observe `path, pause, paused-for-cache, time-pos, duration, speed` for Now Playing, even if the page did not ask.
- Cache the last value of every observed property (dictionary). Re-send the cached value when the page re-observes.
- `mpv-version`: clean `"mpv v0.42.0"` -> `"0.42.0"` (`clean_version`). The page parses major.minor; a prefix breaks resume.
  The AVPlayer engine reports `"0.40.0"` (any value >= 0.39 that parses).
- `time-pos` and `demuxer-cache-time`: throttle to at most one event per 250 ms per property, **trailing edge**
  (always deliver the latest value). Everything else: send immediately.
- Property becomes unavailable -> remove from cache, send nothing.
- End of file -> `mpv-event-ended` with:
  - `{reason:"eof"}`, `{reason:"stop"}`, `{reason:"quit"}`, `{reason:"redirect"}`, `{reason:"other"}`, or
  - `{reason:"error", error:{code:2, message:"<text>", critical:true}}`.

---

## 6. Playback

### 6.1 Layering
`VideoHostView` (UIKit) sits **behind** the `WKWebView` in the same window. The web view is transparent:
`webView.isOpaque = false; webView.backgroundColor = .clear; webView.scrollView.backgroundColor = .clear`.
The web player draws its controls on top (same as the Mac). The page sets a transparent background on the player
route already for the Mac (`:root[data-shell='macos']` rules in `src/App/styles.less`); add the same rules for
`ipados` (section 7.2).

### 6.2 `PlayerEngine` protocol
```swift
protocol PlayerEngine: AnyObject {
    var layerView: UIView { get }                    // added to VideoHostView
    var isPlaying: Bool { get }
    func load(url: URL, headers: [String: String], startAt: Double?) throws
    func stop()
    func setProperty(_ name: String, _ value: Any)   // mpv names from the allow-list
    func observe(_ name: String)                     // emits via onProperty
    var onProperty: ((String, Any?) -> Void)? { get set }   // nil = unavailable
    var onEnded: ((EndReason) -> Void)? { get set }
    func command(_ args: [String])                   // only stop / loadfile reach here
}
```

### 6.3 Engines

| Engine | Use for | Notes |
|---|---|---|
| `MPVEngine` | MKV, AVI, WebM, AV1, TrueHD, DTS, PGS/ASS subtitles, several audio tracks, any unknown | libmpv for iOS. Recommended package: **MPVKit** (Swift Package, VERIFY current URL, licence variant and iPadOS rendering path; use its demo app's render setup). Fallback if MPVKit does not work: VLCKit 4 (then translate VLC state into the mpv properties in 5.8) |
| `AVEngine` | `.mp4/.m4v/.mov` with H.264 or HEVC (incl. Dolby Vision, HDR10) video and AAC/AC-3/E-AC-3 audio | Best HDR/DV, native PiP and AirPlay, lower battery. Must **emulate mpv properties** (6.5) |
| Server HLS | Last resort | The existing web path: the page falls back when the engine reports an error |

### 6.4 `EngineChooser`
Input: the URL and whatever the page knows. Rules, in order:
1. Path ends with `.mkv`, `.avi`, `.webm`, `.ts`, `.m2ts` -> mpv.
2. Library stream (`/api/downloads/stream/lf_<id>`) -> ask the server for codec info (server change S2, section 9) and
   choose: AV1 or DTS/TrueHD or PGS -> mpv; H.264/HEVC + AAC/AC-3/E-AC-3 in MP4/MOV -> AVPlayer.
3. Offline file on disk -> look at the extension and the `codec` field saved in the item.
4. Anything else (addon streams, torrents via the streaming server) -> mpv.
5. If AVPlayer has not reached `readyToPlay` within 5 s, or fails -> retry the same URL in mpv once.
6. If mpv fails -> emit `mpv-event-ended {reason:"error",...}` so the web player shows its error / HLS fallback.

Phase 1 ships **mpv only**. AVEngine and the chooser come in phase 4.

### 6.5 AVEngine: mpv property emulation
The web player only understands mpv properties. Map them:

| mpv property | From AVPlayer |
|---|---|
| `mpv-version` | constant `"0.40.0"` |
| `path` | current URL string, or unavailable when stopped |
| `duration` | `currentItem.duration.seconds` (when finite) |
| `time-pos` | periodic time observer every 0.25 s |
| `pause` | `timeControlStatus == .paused` |
| `paused-for-cache` | `timeControlStatus == .waitingToPlayAtSpecifiedRate` |
| `seeking` | true between `seek(to:)` and its completion |
| `demuxer-cache-time` | end of the last `loadedTimeRanges` range |
| `eof-reached` | `AVPlayerItemDidPlayToEndTime` |
| `speed` | `rate` |
| `volume`, `mute` | `volume * 100`, `isMuted` |
| `video-params` | `{w, h}` from `presentationSize` |
| `track-list` | build from `AVMediaSelectionGroup` (audible + legible): `[{id, type:"audio"/"sub", lang, title, codec, default, selected}]`. Audio ids start at 1, sub ids start at 1 (mpv style) |
| `aid` / `sid` | selected option's id; `sid` `"no"` when subtitles off |
| set `pause` | `play()` / `pause()` |
| set `time-pos` | `seek(to:, toleranceBefore: .zero, toleranceAfter: .zero)` |
| set `aid` / `sid` | `select(_:in:)`; `sid = "no"` -> `select(nil, in: legible)` |
| set `speed` | `rate` |
| set `volume` / `mute` | `volume` / `isMuted` |
| set `sub-*` style props | apply to the app's own subtitle overlay (6.7); ignore if not applicable |
| `start=+N` in loadfile | seek to N before play |

Write unit tests (`AVEnginePropertyTests`) with a fake player for this mapping.

### 6.6 Picture in Picture and AirPlay
- Capabilities: Background Modes -> **Audio, AirPlay, and Picture in Picture**. Audio session category `.playback`,
  mode `.moviePlayback`, activate on load.
- AVEngine: `AVPictureInPictureController(playerLayer:)`, `canStartPictureInPictureAutomaticallyFromInline = true`.
  AirPlay: `allowsExternalPlayback = true`; add an `AVRoutePickerView` button in the native overlay (6.8).
- MPVEngine PiP: needs frames rendered into an `AVSampleBufferDisplayLayer` with
  `AVPictureInPictureController.ContentSource(sampleBufferDisplayLayer:playbackDelegate:)`. This is a **spike**
  (phase 5). If it is not reliable, ship without PiP for mpv files and say so in the README.
- MPVEngine AirPlay: not possible as video AirPlay. When the user picks AirPlay on an mpv file, load the server's HLS
  URL for the same stream in AVPlayer instead (same as a browser plays it).
- When the scene goes to background: if PiP or external playback is active, keep playing; otherwise **pause**.

### 6.7 Subtitles
- mpv renders all subtitle formats itself. Sidecar files next to offline downloads load automatically
  (`sub-auto=fuzzy` or pass `sub-files` on load).
- AVEngine: embedded legible tracks render natively. Sidecar `.srt` / `.vtt` from offline downloads: parse to cues and
  draw in a native `SubtitleOverlayView` above the video and below the web view. Apply `sub-scale`, `sub-pos`,
  `sub-color`, `sub-back-color`, `sub-border-color`, `sub-delay` from `mpv-set-prop`.

### 6.8 Native overlay buttons
The web player owns the controls. The only native buttons are **PiP** and **AirPlay**, exposed to the page so it can
show them in its own menu: the touch plugin (7.3) calls
`window.webkit.messageHandlers.shell.postMessage(JSON.stringify({id:0,type:6,args:["ipad-pip-toggle"]}))` and
`["ipad-airplay-pick"]`. Add these two methods to the bridge (iPad-only methods start with `ipad-`).
`ipad-airplay-pick` presents an `AVRoutePickerView` programmatically (call its internal button's `sendActions`).

---

## 7. Web UI changes (touch mode)

All web changes live in a **new UI plugin `touch`** plus the small edits listed below.
Scaffold with `pnpm plugin:new touch "Touch mode"`. Read `docs/plugins.md` for the slot API.

### 7.1 Detection
```js
// plugins/touch/ui/detect.js
export function isIpadApp() {
    return typeof window !== 'undefined' && window.cinemaNative && window.cinemaNative.platform === 'ipados';
}
export function isCoarsePointer() {
    return typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
}
// touch mode = iPad app, or any coarse-pointer device (Safari on iPad, Android tablets) when the setting allows
```
`plugin.json`: `defaultEnabled: true`, no env. Touch mode must change **nothing** when neither check is true.
Add a per-profile setting in Settings (slot `settingsSections`): "Touch mode: Auto / On / Off" (default Auto).

### 7.2 Styles
When touch mode is on, the plugin sets `document.documentElement.dataset.touch = 'true'`. Add a stylesheet in the
plugin (`plugins/touch/ui/touch.less`) scoped under `:root[data-touch='true']`:
- Minimum tap target 44 × 44 px on buttons, menu items, chips, nav items, seek bar thumb (28 px visible thumb, 44 px hit area).
- Interface zoom: default **100%** on iPad (core default is 90%). Change the default only when `isIpadApp()`; do not
  change other clients. Find the zoom setting by searching `interfaceScale` in `src/` (there is a test `tests/interfaceScale.spec.js`).
- Respect safe areas: `padding: env(safe-area-inset-*)` on the top bar, bottom bars and the player controls.
- Horizontal rows: `scroll-snap-type: x proximity`, `-webkit-overflow-scrolling: touch`, hide scrollbars.
- Disable hover-only effects (`@media (hover: none)`), so cards do not stay "hovered" after a tap.

Also add to `src/App/styles.less` the iPad twin of the existing Mac rules (lines with `:root[data-shell='macos']`):
copy each rule with `:root[data-shell='ipados']`. This is an upstream file: list the edit in
`docs/upstream-touchpoints.md`.

### 7.3 Interaction replacements

| Mac / desktop pattern | Where in the code | Touch replacement |
|---|---|---|
| Hover info panel on Smart filters results | plugin `find` (search its `ui/` for the hover panel) | Tap shows a peek card under the poster; second tap opens the title. Implement inside `find` behind `dataset.touch` (plugins cannot import each other; read the attribute from the DOM) |
| Right-click menu on an episode | slot `videoMenuItems`, `plugins/offline/ui/EpisodeMenuItems.js` | Long-press (500 ms, no movement > 10 px) opens the same menu; `navigator.vibrate` is not on iOS, so no haptics from web; the app adds a light haptic when it sees `contextmenu`-like events (optional) |
| Poster card actions | Board / Discover rows | Long-press menu: Play, Download to iPad, Add to library, Mark watched, Cast. Use existing actions; do not add server routes |
| "Download to Mac ▾" popup | `plugins/offline/ui/MetaButton.js` (core `Popup` in a portal) | Keep the popup; make items 48 px tall |
| Hover seek preview | `src/routes/Player` seek bar | Drag shows a time bubble above the finger |
| Copilot drawer | plugin `ai` | Full-height side panel when width ≥ 900 px; bottom sheet (70% height) below that |

Long-press helper (put in `plugins/touch/ui/longPress.js` and also copy into any other plugin that needs it,
because plugins cannot import each other):
```js
export function onLongPress(el, cb, { ms = 500, slop = 10 } = {}) {
    let t = null, x0 = 0, y0 = 0;
    const clear = () => { if (t) { clearTimeout(t); t = null; } };
    el.addEventListener('pointerdown', (e) => {
        if (e.pointerType !== 'touch') return;
        x0 = e.clientX; y0 = e.clientY;
        t = setTimeout(() => { t = null; cb(e); }, ms);
    });
    el.addEventListener('pointermove', (e) => {
        if (t && (Math.abs(e.clientX - x0) > slop || Math.abs(e.clientY - y0) > slop)) clear();
    });
    ['pointerup', 'pointercancel', 'pointerleave'].forEach((n) => el.addEventListener(n, clear));
}
```

### 7.4 Player gestures (slot `playerOverlays`)
A transparent full-screen gesture layer in the player, **only in touch mode**, below the web player's controls bar
and above the video area. It calls the player's existing handlers (look at `src/routes/Player/Player.js`:
`onPlayRequested`, `onPauseRequested`, `onKeyboardSeekRequested`, `onNextVideoRequested`) through whatever the slot
API exposes; if a handler is not exposed, dispatch the same synthetic keyboard events the `remote` plugin uses
(`plugins/remote/ui/ReceiverBridge.js`: `ArrowLeft`, `ArrowRight`, `Space`, `KeyF`).

| Gesture | Action |
|---|---|
| Single tap | Toggle controls visibility |
| Double tap, left third | Seek −10 s (show "−10" ripple) |
| Double tap, right third | Seek +10 s |
| Horizontal pan | Scrub: show target time; seek on release |
| Vertical pan, right half | Volume (send `ipad-volume` with 0–1; native sets it via `MPVolumeView`'s slider) |
| Vertical pan, left half | Brightness (send `ipad-brightness` with 0–1; native sets `UIScreen.main.brightness`) |
| Pinch out / in | Fill / fit (`mpv-set-prop panscan` 1.0 / 0.0; AVEngine maps to `videoGravity`) |
| Swipe down from top third | Leave player (same as the back button); if PiP is available, start PiP instead |

Add `ipad-volume` and `ipad-brightness` to the bridge (iPad-only, value clamped 0–1).
Plugin `skip` buttons: in touch mode, at least 56 px tall, bottom-right, above the home indicator.

### 7.5 Offline plugin wording
`plugins/offline/ui/logic.js` `wordsFor(api)`: add an iPad word set used when `window.cinemaNative?.platform === 'ipados'`:
"Download to iPad", "On iPad ✓", "On this iPad", "Downloading to iPad · N%". **Do not change the Mac strings**
(`plugins/offline/AGENTS.md` says they must stay). Add Jest tests in `plugins/offline/test/offline.spec.js`.

### 7.6 Other small web edits
- `plugins/remote/ui/logic.js` `detectDeviceName`: return `'iPad (App)'` when `window.cinemaNative?.platform === 'ipados'`
  (pass a flag in; keep the function pure and add a test case in `test/remote.spec.js`).
- `plugins/metalfx/ui/useMetalFx.js`: treat `window.cinemaNative?.features?.metalfx === true` as a native shell.
- `plugins/controllers`: Settings › Controllers shows when `window.__cinemaPad` exists (the iPad injects it), so no
  change, but drop the Siri Remote preset text on iPad.
- Run `pnpm test`, `pnpm lint`, `npx webpack --mode production`. Update `docs/upstream-touchpoints.md` and run
  `pnpm check:upstream`.

---

## 8. Offline downloads ("On this iPad")

Port `desktop/src-tauri/src/offline.rs`. The **page-facing behaviour must be identical** so the `offline` plugin
needs only the wording change in 7.5.

### 8.1 Data model (`OfflineItem.swift`)
Same fields and **same JSON keys (camelCase)** as `struct Item` in `offline.rs`:
```
id ("lf_<fileId>" or "wv_<videoId>"), fileId (0 while waiting), libraryId?, kind ("movie"|"series"), title,
year?, season?, episode?, imdbId?, name, size, bytes, state, error?, path (relative, "" while waiting),
poster? (file name in posters folder), posterUrl?, resolution?, codec?, addedAt, doneAt?, position, duration,
watched, videoId?, note?, missingSince?, subLangs [String], subPick?, subs [String], subsDone
```
`state` enum (lowercase JSON): `waiting, queued, downloading, paused, signin, failed, done`.

### 8.2 Storage
- Videos: `Documents/HomeBot Cinema/` + `relativePath(...)`:
  - series: `TV/<Title>/Season NN/<name>` (or `TV/<Title>/<name>` with no season)
  - movie: `Movies/<Title (Year)>/<name>` (or `Movies/<Title>/<name>`)
  - `safeComponent(raw, max)`: control chars and `/\:*?"<>|` -> space; collapse spaces; trim `.` and space;
    max 100 chars for titles, 180 for names; empty -> `Untitled`.
- Partial files: `<target>.part`, renamed when complete.
- List: `Application Support/offline/library.json`; posters in `Application Support/offline/posters/`.
- Info.plist: `UIFileSharingEnabled = YES`, `LSSupportsOpeningDocumentsInPlace = YES` so downloads show in Files.
- Exclude videos from iCloud backup: set `URLResourceValues.isExcludedFromBackup = true` on the `HomeBot Cinema` folder.
- Save `library.json` at most every 5 s while progress changes, and on every state change.

### 8.3 Constants (copy)

| Name | Mac value | iPad value |
|---|---|---|
| `MAX_ACTIVE` | 2 | 2 |
| `KEEP_FREE` | 1 GB | **2 GB** (iPads have less disk) |
| progress emit | every 500 ms | same |
| `POLL_EVERY` (waiting titles) | 60 s | same, while app is in foreground |
| `POLL_GAP` | 5 s minimum between polls | same |
| `GONE_AFTER` | 10 min | same |
| `MAX_POSTER_BYTES` | 4 MB | same |
| `MAX_SUB_BYTES` | 5 MB | same |
| `MAX_SUBS` | 8 | same |
| retry backoff | 2, 4, 8 … 60 s | same (`backoff(n) = min(2^min(n,6), 60)`) |

### 8.4 Accepting items from the page (`offline-add`)
Port `item_from_page`, `waiting_from_page`, `subs_from_page`, `place`, `video_id_ok`, `poster_url_ok`, `lang_ok`:
- Library file entry needs a positive integer `fileId`; text fields are length-limited; refuse anything invalid.
- Waiting entry (`server: true`) needs a valid `videoId` (`tt\d{1,10}` or `tt\d+:\d{1,4}:\d{1,5}`).
- `subLangs`: up to 4 unique 2–3 letter lowercase codes. `subPick`: a code or `"off"`.
- `posterUrl` only `https` with a public host (no localhost, `.local` or IP literal).
- **Never accept a URL or path for the video from the page.** Always rebuild:
  `<current server origin>/api/downloads/stream/lf_<fileId>/video.mp4/?direct=1`.
- After add: emit the list to the page (`window.__cinemaOfflineDispatch({items:[{id,state,bytes,size,error,fileId,videoId,note}]})`),
  start the pump.

### 8.5 Download engine (`DownloadManager.swift`)
- `URLSessionConfiguration.background(withIdentifier: "<bundle id>.offline")`,
  `sessionSendsLaunchEvents = true`, `isDiscretionary = false`, `allowsCellularAccess` = user setting
  (default **off**: "Download over cellular" toggle in Settings).
- Implement `application(_:handleEventsForBackgroundURLSession:completionHandler:)` and store the handler; call it in
  `urlSessionDidFinishEvents(forBackgroundURLSession:)`.
- Each request: `Cookie: CF_Authorization=<fresh value>` (only for the configured server origin),
  `Range: bytes=<bytes already on disk>-` when resuming.
- **Redirects:** implement `urlSession(_:task:willPerformHTTPRedirection:...)` and pass `nil` (never follow).
- On response, run the ported `decide(status, offset, expected, contentRange, contentType, contentLength)`:

| Server answer | Decision |
|---|---|
| 3xx, 401, 403, or `Content-Type: text/html` | **signin**: stop, state `signin`, note "Waiting for a sign-in: open Cinema in this app" |
| 404 | **gone**: state `failed` |
| 206 with `Content-Range` start == offset, total == expected | append (offset 0 -> from start) |
| 206 with a different total | restart with the new size |
| 206 from another offset | restart |
| 206 without `Content-Range` | retry later |
| 200 with `Content-Length` != expected | restart with that size |
| 200 | write from start |
| 416 with `bytes */<total>` | restart with that total |
| anything else | retry with backoff |

  Port the Rust unit tests for `decide`, `parse_content_range`, `backoff` exactly.
- Background tasks give you a temp file at the end, not a stream. So: for a **fresh** download use
  `downloadTask` and move the temp file to the target. For **resume**, prefer the system `resumeData`
  (`cancel(byProducingResumeData:)` when pausing; `downloadTask(withResumeData:)`). If no resume data exists, use a
  `Range` request into a separate download task and **append** its temp file to the `.part` file after checking
  `decide()` on the response. Write a test for the append path.
- Disk check before starting: free space (`volumeAvailableCapacityForImportantUsage`) must exceed
  `remaining bytes + KEEP_FREE`, else `failed` with "Not enough space on this iPad (needs X, Y free)".
- On cookie change (4.3): cancel-with-resume-data and restart running tasks so they carry the new cookie.
- When finished: rename `.part` -> target, `state = done`, `doneAt = now`, fetch subtitles if not done, local
  notification "Downloaded: <title>".

### 8.6 Waiting titles
Port `poll_verdict` and `apply_poll`. `GET /api/offline/videos?ids=<comma separated videoIds>` with the cookie:
- 3xx/401/403/HTML -> signin; 404 -> unsupported (keep waiting); 200 JSON -> apply.
- Per video state: `library` (+ `entry`) -> build a real item from the entry and queue it (replaces the waiting one);
  `server` -> note "On the server · N%" (or "On the server · paused there", "On the server · adding it to the library");
  `searching` -> "The server is looking for a release"; `failed` -> state failed with the server's error (max 300 chars);
  missing -> "Waiting for the server", and after `GONE_AFTER` -> failed with
  "The server no longer has this: download it again from the title's page".
- Poll every 60 s while the app is in the foreground and any item is waiting; also when the page sends `offline-sync`
  (but never more than once per 5 s). Optionally register a `BGAppRefreshTask` to poll in the background (best effort).

### 8.7 Subtitles
Port `spawn_subs_for`, `sub_ext`, `sub_name`:
`GET /api/offline/subtitles/<fileId>?langs=<subLangs joined by ,>` -> list of keys; then
`GET /api/offline/subtitles/<fileId>/<key>` for each (max 8, max 5 MB each). Save beside the video as
`<video name without ext>.<lang>.<ext>`. A failed subtitle never fails the video; retry next time the library opens.

### 8.8 Offline library UI (`OfflineLibraryView.swift`)
Native SwiftUI port of `desktop/dist/offline.html`:
- Grid of posters (adaptive columns, min 160 pt), sections Movies / TV (show -> seasons -> episodes).
- Per item: state badge, progress ring, size, note, error; swipe to delete (confirm alert) and long-press menu
  (Play, Delete, Mark watched).
- Top: storage bar ("12.4 GB used by downloads · 48 GB free"), "Download over cellular" toggle.
- Removing a waiting item only forgets it on the iPad (server keeps it).
- Reachable from: the page's "On this iPad" button (`offline-open`), menu **Go › On this iPad (⌘8)**, the
  start-up fallback (4.6).

### 8.9 Offline player
Uses the same engines (6.3) with a minimal native control bar (play/pause, ±10 s, seek bar, audio and subtitle menus,
fullscreen, PiP). Port `resume_at` (start from 0 if watched, position < 30 s, or within 60 s of the end) and
`file_options` (`start=+N`, `sid=no` for `"off"`, `slang=<code>` otherwise). Save `position`/`duration` every 10 s and
on pause/exit; mark `watched` past 90%. Auto-play next episode of the same show/season when one is downloaded.

### 8.10 Offline progress back to the server (new on iPad)
Queue `{videoId, position, duration, watched, at}` entries made offline in `Application Support/offline/progress-queue.json`.
When the server is reachable and signed in, send them (server change S1). On success remove them. Never block the UI.

---

## 9. Server changes

Keep them small. Each needs a `*.nt.js` test and must pass `pnpm test:server`. **Before deploying, tell the user**
(restart = about 10 s outage).

| Id | Change | Where | Notes |
|---|---|---|---|
| S1 | Accept offline watch progress | First look at `server/profile_routes.js` (`/api/sync/*`) and `server/watch_history.js`. If an existing route can record progress for a video id, use it from the app. Only if none fits: add `POST /api/offline/progress` to plugin `offline` (`plugins/offline/server/index.js`), body `{items:[{videoId, position, duration, watched, at}]}`, profile required, not kids, max 200 items, validate `videoId` like `video_id_ok` | Profile comes from the profile cookie in the web view; the native request must send the same cookies the page has for that origin (copy all cookies for the origin from the cookie store, not only `CF_Authorization`) |
| S2 | Codec info for direct play | Add `container`, `videoCodec`, `audioCodecs`, `subtitleCodecs`, `hdr` to the answer of a small new route `GET /api/downloads/info/:id` (core `server/downloads_manager.js` or library code), computed with ffprobe once and cached in the DB | Login required; `Cache-Control: private, no-store`; path must pass `isInsideRoots` |
| S3 (optional, later) | "Travel size" copies | Plugin `offline`: like `/api/offline/browser/:fileId` but with a size target (e.g. 1080p HEVC at ~4 Mbps) | Only after v1 ships |

No other server changes. Do not touch Transmission, Sentinel, auth.

---

## 10. Now Playing, keyboard, controllers, remote

### 10.1 Now Playing (`NowPlaying.swift`, port of `nowplaying.rs`)
- Inputs: properties `path, pause, paused-for-cache, time-pos, duration, speed` and `media.metadata {title, artist, artUrl}`.
- Update `MPNowPlayingInfoCenter.default().nowPlayingInfo` with title, artist, artwork (download `artUrl` only if https),
  elapsed time, duration, playback rate. Update only when something changes or the position jumps more than 2 s
  from the extrapolated one (seek), not every frame.
- Clear when `path` becomes unavailable.
- `MPRemoteCommandCenter`: play, pause, togglePlayPause, nextTrack, skipForward (10 s), skipBackward (10 s),
  changePlaybackPosition.
  - play/pause/toggle/next -> send `media-key` with `"play"`, `"pause"`, `"play-pause"`, `"next-track"` to the page.
  - skip and change position -> set `time-pos` on the engine directly.

### 10.2 Keyboard (`KeyCommands.swift`)
The web player already handles keys from a hardware keyboard inside the web view. Add `UIKeyCommand`s only for app
commands so they show in the hold-⌘ overlay and the iPadOS 26 menu bar:

| Shortcut | Command | Mac equivalent (`main.rs` menu ids) |
|---|---|---|
| ⌘1 | Go › Home | `go-home` |
| ⌘2 | Go › Discover | `go-discover` |
| ⌘3 | Go › Library | `go-library` |
| ⌘4 | Go › Calendar | `go-calendar` |
| ⌘5 | Go › Downloads | `go-downloads` |
| ⌘8 | Go › On this iPad | offline |
| ⌘F | Search | `go-search` |
| ⌘, | Settings | `go-settings` |
| ⌘[ / ⌘] | Back / Forward | `go-back`, `go-forward` |

Check `desktop/src-tauri/src/main.rs` around the menu handling (`"go-home" =>` etc.) to see how each navigates (it
sets `location.hash` to a route). Do the same with `evaluateJavaScript`.

### 10.3 Game controllers (`GamepadBridge.swift`)
Port `gamepad.rs` and `gamepad/gamepad_bridge.m`: GameController framework, poll at 60 Hz on the main queue with a
`CADisplayLink`, push `window.__cinemaPad.update({pads})` (shape in `plugins/controllers/AGENTS.md`), re-send once a
second while connected. Inject `gamepad_shim.js` unchanged at document start. Keep the Home/Xbox button for the app.
Set `GCSupportsControllerUserInteraction = YES` in Info.plist.

### 10.4 Remote and cast
Plugin `remote` runs inside the web view; nothing native. Make sure 7.6 (device name) is done, and that the iPad's
`ReceiverBridge` registers only when the user enables "Use this iPad as a screen" in Settings › Remote & Cast
(default off on iPad; default on for the Mac).

---

## 11. Platform details

### 11.1 Info.plist keys (complete list to add)
```
CFBundleDisplayName            = HomeBot Cinema
UIRequiresFullScreen           = NO          (allow Split View / Stage Manager)
UISupportedInterfaceOrientations~ipad = all four
UIApplicationSupportsMultipleScenes  = YES
UIBackgroundModes              = [audio]     (Audio, AirPlay, and Picture in Picture)
UIFileSharingEnabled           = YES
LSSupportsOpeningDocumentsInPlace = YES
NSLocalNetworkUsageDescription = (4.5)
NSAppTransportSecurity         = { NSAllowsLocalNetworking = YES }
GCSupportsControllerUserInteraction = YES
CinemaOrigin                   = $(CINEMA_ORIGIN)
CinemaLocalOrigin              = $(CINEMA_LOCAL_ORIGIN)
```
`UIDeviceFamily` = `[2]` (iPad only) for v1.

### 11.2 Web view configuration
```swift
let cfg = WKWebViewConfiguration()
cfg.websiteDataStore = .default()
cfg.allowsInlineMediaPlayback = true
cfg.mediaTypesRequiringUserActionForPlayback = []
cfg.allowsPictureInPictureMediaPlayback = true
cfg.preferences.isElementFullscreenEnabled = true
cfg.userContentController.addUserScript(ipadShim)      // .atDocumentStart, main frame only
cfg.userContentController.addUserScript(gamepadShim)   // .atDocumentStart, main frame only
cfg.userContentController.add(shellHandler, name: "shell")
let wv = WKWebView(frame: .zero, configuration: cfg)
wv.isOpaque = false; wv.backgroundColor = .clear; wv.scrollView.backgroundColor = .clear
wv.scrollView.contentInsetAdjustmentBehavior = .never   // the page handles safe areas with env()
wv.allowsBackForwardNavigationGestures = true
wv.customUserAgent = nil  // keep Safari UA; the page detects the app with window.cinemaNative
#if DEBUG
wv.isInspectable = true
#endif
```
- `WKNavigationDelegate.decidePolicyFor`: allow the public origin, the local origin, and the Cloudflare Access team
  domain (`*.cloudflareaccess.com`) plus identity providers it redirects to. Open any other `target=_blank` or
  external link in `SFSafariViewController`.
- `WKUIDelegate`: implement `runJavaScriptAlertPanel`, `runJavaScriptConfirmPanel`, `runJavaScriptTextInputPanel`
  with `UIAlertController` (the web UI should not use them, but sign-in pages might).
- Handle `webViewWebContentProcessDidTerminate`: reload the current URL.

### 11.3 Scenes and multitasking
- Each window (`UIWindowScene`) has its own web view and its own `ShellBridge`, but **one shared** `PlayerEngine`
  owner per scene (a second window playing starts its own engine). `OfflineStore`, `HomeMode`, `NowPlaying` are
  app-wide singletons.
- Background: on `sceneDidEnterBackground`, pause playback unless PiP or AirPlay is active (Mac roadmap: "pause on minimize").

### 11.4 Locked folder (plugin `vault`)
Keep the server passcode as the only gate. When the current route contains the vault route (search `vault` routes in
`plugins/vault/ui`), blur the window snapshot in the app switcher (`sceneWillResignActive` -> add a blur view).
Never offer vault files for download (the server already excludes them).

### 11.5 Licences
The project is GPL-2.0. libmpv/FFmpeg have GPL or LGPL builds. Ship their licence texts in `Resources/Licenses/`,
show them in Settings › About, and keep a source offer link (the GitHub repo) there. Record which MPVKit variant
(GPL or LGPL) you used in `ipad/README.md`.

### 11.6 MetalFX
MetalFX exists on iPadOS. Phase 6 only:
1. Port `research/metalfx_benchmark/metalfx_upscaler.swift` into a test target and run it on the user's iPad.
2. Enable the feature only if 1080p -> 4K holds 24 fps with headroom and the device is M-series. Otherwise report
   `metalfx: false` and the plugin hides itself.
3. Works only on the mpv path where the app owns the frames.

---

## 12. Phases, tasks and acceptance checks

Work in this order. Tick each box in this file as you finish it.

### Phase 0: spikes (2–3 days)
- [x] XcodeGen project builds and runs an empty SwiftUI app on an iPad (or the iPad simulator).
- [x] Add MPVKit (or the chosen libmpv package) and play a local MKV (HEVC 10-bit + DTS + PGS) in a plain `UIView`.
- [x] Transparent WKWebView over a playing video view: the web content is visible, video shows through.
- [x] Load the real server in the web view, sign in through Cloudflare Access, read `CF_Authorization` from the cookie store.
- [x] Play a library file with `?direct=1` in mpv with the cookie header.
- **Check:** write the results (what worked, versions, any VERIFY answers) in section 15.

### Phase 1: shell and playback parity (1–2 weeks)
- [x] `ServerConfig` + tests, `SetupView`, start-up decision (4.6) without home mode.
- [x] `CinemaWebView` with config 11.2, navigation policy, UI delegate.
- [x] `ipad_shim.js` (5.2) and `ShellBridge` (5.3–5.8) with **MPVEngine only**.
- [x] `ShellBridgeTests`: refused loadfile cases (file://, javascript:, extra options, >5 args), direct-play rewrite
      (same origin adds `/` and `direct=1`; other origin unchanged; existing `direct` unchanged), allow-list of props,
      cookie header only same origin.
- [x] Now Playing (10.1).
- [x] Pause on background (11.3).
- **Check:** on an iPad: sign in, pick a profile, play a movie and a series episode from the server library; audio and
  subtitle menus list embedded tracks with the Mac's formatting; resume position works (stop, reopen: continues);
  next episode plays; lock screen controls work; Admin › Now playing shows the play as direct, not transcoded.

### Phase 2: touch mode (1 week)
- [x] `touch` plugin: detection, setting, styles, safe areas, zoom default 100% on iPad.
- [x] Long-press menus (episodes, posters), Smart filters peek card, copilot sheet.
- [x] Player gesture layer (7.4) and `ipad-volume`, `ipad-brightness` bridge methods.
- [x] `src/App/styles.less` iPad rules; `docs/upstream-touchpoints.md`; `pnpm check:upstream`.
- [x] Jest tests for detection and long-press logic; `pnpm test` and `pnpm lint` green.
- **Check:** in a desktop browser and the Mac app, nothing looks or behaves differently (compare screenshots of Home,
  a title page, the player). On iPad: every button is tappable with a finger; no hover-only feature is unreachable;
  all gestures work; Split View at one third is usable.

### Phase 3: offline (1–2 weeks)
- [x] `OfflineItem`, `OfflineRules` + ported tests (`decide`, `parse_content_range`, `backoff`, `safe_component`,
      `relative_path`, `video_id_ok`, `subs_from_page`, `apply_poll`, `poll_verdict`, `resume_at`, `file_options`, `sub_name`).
- [x] `OfflineStore` + `DownloadManager` (background session, resume, sign-in stop, disk check).
- [x] Subtitles, posters, waiting titles polling.
- [x] `OfflineLibraryView`, offline player, start-up fallback.
- [x] Web: iPad words in `wordsFor` (7.5) + tests.
- [x] Server S1 (or reuse of an existing route) + offline progress queue (8.10).
- **Check:** download a movie and a season at home; switch to the public address mid-download (turn off Wi-Fi, use
  cellular with the toggle on): it resumes; force-quit the app mid-download: it continues and completes; airplane mode:
  the app opens On this iPad and plays with subtitles in the profile's language; expire the sign-in (sign out in the
  web UI): downloads go to "sign-in needed" and resume after signing in; a captive portal page is never saved as video
  (test by pointing a hosts entry or a local proxy to return HTML); back online, Continue watching on the Mac shows the
  offline progress.

### Phase 4: AVPlayer, PiP, AirPlay (1 week)
- [x] Server S2 (codec info) + test.
- [x] `AVEngine` with property emulation (6.5) + tests; `EngineChooser` (6.4) with the 5 s fallback.
- [x] PiP and AirPlay for AVEngine; `ipad-pip-toggle`, `ipad-airplay-pick`; buttons in the player menu via the touch plugin.
- [x] AirPlay of an mpv file switches to the HLS URL in AVPlayer.
- **Check:** an HEVC Dolby Vision MP4 plays in AVPlayer with HDR on an iPad Pro; an MKV still plays in mpv; PiP keeps
  playing when going Home; AirPlay to an Apple TV works for both kinds of file; tracks and resume still work in both engines.

### Phase 5: home mode, controllers, polish (1 week)
- [x] `HomeMode` + ported tests; Local Network permission flow.
- [ ] Game controllers (10.3); Settings › Controllers works.
- [ ] Key commands and iPadOS 26 menu bar (10.2).
- [ ] Multiple windows (11.3), Locked folder blur (11.4).
- [x] mpv PiP spike (6.6); ship or document.
- **Check:** at home the app uses the local address (verify in Admin › Now playing or server logs: requests not via
  Cloudflare); leaving home falls back within ~9 s without interrupting playback; an Xbox or PlayStation controller
  navigates the UI and controls the player; ⌘ shortcuts work with a Magic Keyboard.

### Phase 6: optional
- [ ] MetalFX on M-series iPads (11.6).
- [ ] Travel-size downloads (S3).

### Phase 7: release (2–3 days)
- [ ] `ipad/README.md`: requirements, build, private build with `Private.xcconfig`, signing, install, known limits.
- [ ] `ipad/scripts/build-ipad.sh` (`xcodebuild -scheme HomeBotCinema -configuration Release archive` then
      `-exportArchive` with an `ExportOptions.plist` for `development` or `ad-hoc`).
- [ ] Update `docs/native-apps.md` status table (iOS row) and the main `README.md` "Native companion apps" list.
- [ ] Licences screen (11.5).
- **Check:** a fresh install from the built `.ipa` on the user's iPad goes through setup, sign-in, playback and an
  offline download with no Xcode attached.

---

## 13. Testing summary

| Layer | Tool | Command |
|---|---|---|
| Swift rules and bridge | XCTest | `xcodebuild test -scheme HomeBotCinema -destination 'platform=iOS Simulator,name=iPad Pro 13-inch (M4)'` (VERIFY simulator name with `xcrun simctl list`) |
| Web UI and plugins | Jest | `pnpm test` |
| Server | node:test | `pnpm test:server` |
| Lint | eslint | `pnpm lint` (0 errors) |
| Upstream edits | script | `pnpm check:upstream` |
| Manual | real iPad | the phase checks in section 12 |

Simulator limits: no hardware HEVC decode guarantees, no PiP with AirPlay, no real background-session behaviour.
Do the phase 3 and 4 checks on a real iPad.

---

## 14. Distribution and risks

**Distribution (v1):** not the App Store. Options, cheapest first:
1. Xcode run on the user's own iPad with a free Apple ID (the app expires after 7 days; fine for development).
2. Paid Apple Developer Program: Ad Hoc builds for registered iPads, or TestFlight **internal** testing.
3. App Store: not planned. GPL-2.0 and App Store terms conflict, and review of a media app with addon sources is
   unlikely to pass.

| Risk | Impact | Mitigation |
|---|---|---|
| libmpv on iPadOS rendering or packaging problems | No direct play of MKV | Phase 0 spike first; fallback VLCKit behind the same `PlayerEngine` protocol |
| PiP for mpv not feasible | No PiP for MKV files | Ship PiP for AVPlayer files only; document it |
| Cloudflare cookie in background downloads expires | Downloads stall | `signin` state + notification; resume after sign-in |
| Home-mode cookie hand-over differs on iOS WebKit | Home mode fails | VERIFY in phase 5; fall back to public address (works, just slower) |
| Touch CSS leaks into browser/Mac | Regressions for everyone | Everything scoped under `data-touch` / `data-shell='ipados'`; screenshot comparison in phase 2 check |
| Battery and heat with mpv software decode (AV1 on older iPads) | Poor experience | Chooser prefers AVPlayer when it can; show a warning for AV1 on non-M-series iPads |
| iPad storage | Downloads fail | 2 GB reserve, clear errors, storage bar, cellular off by default |

---

## 15. Findings and open questions (agent fills this in)

- Phase 0 results (2026-12-20):
  - **Section 0 complete**: Read `AGENTS.md`, `desktop/README.md`, `docs/native-apps.md`, `docs/plugins.md`, `plugins/{offline,remote,controllers,metalfx}/AGENTS.md`, `desktop/src-tauri/src/{shell_shim.js,shell.rs,server.rs,home.rs,nowplaying.rs,gamepad.rs,offline.rs}`, and relevant parts of `main.rs`, `mpv.rs`, `src/App/styles.less`, `server/watch_history.js`, `server/profile_routes.js`.
  - **Toolchain**: Xcode 26.6 (`17F113`), `DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer` (`xcode-select` points to CommandLineTools). SDKs present: `iPhoneOS26.5` and `iPhoneSimulator26.5`. Metal toolchain installed (`17F109`). XcodeGen installed at `/opt/homebrew/bin/xcodegen`. `ffmpeg`, `ffprobe`, and `mpv` installed via Homebrew.
  - **Empty SwiftUI app build**: Created `ipad/` layout (`project.yml`, `Config/Base.xcconfig`, `Config/Private.xcconfig.example`, `Resources/Info.plist` with all section 11.1 keys and **no** `NSAllowsArbitraryLoads`, entitlements, asset catalog placeholders, `scripts/sync-shims.sh`), updated `.gitignore` (section 3.3), generated `ipad/HomeBotCinema.xcodeproj`. **Both** `xcodebuild -target HomeBotCinema -sdk iphonesimulator SYMROOT=build OBJROOT=build/obj CODE_SIGNING_ALLOWED=NO build` (arm64 + x86_64) and `-sdk iphoneos` (arm64) succeeded (`BUILD SUCCEEDED`).
  - **Phase 0 spike code written (not yet run/compiled with MPVKit)**: `ipad/HomeBotCinema/Player/MPVSpikeView.swift` (`CinemaMetalLayer` + `MPVSpikeView` using `vo=gpu-next`, `gpu-api=vulkan`, `gpu-context=moltenvk`, hardened options matching `main.rs`, safe `wid` pointer passing, `direct=1` rewrite, same-origin cookie header, no `log-file`, redacted logs) and `ipad/HomeBotCinema/App/Phase0SpikeView.swift` (transparent `WKWebView` over `MPVSpikeView`, server URL loader, `CF_Authorization` presence check without printing the token, local MKV picker, `?direct=1` play button). `ipad/HomeBotCinemaTests/SpikeSmokeTests.swift` placeholder added.
  - **Target device & toolchain update (2026-12-20)**: Skipping iOS Simulator download per user. Xcode updated to **27.3 (`27C47`)**, matching the connected **iPad Pro (11-inch) (4th generation, M2 / `iPad14,3`, 256 GB)** running **iPadOS 27.3** (`24C69`, wired, paired, `developerModeStatus: enabled`, `ddiServicesAvailable: true`).
    - Apple account is now configured in Xcode (`1` account); still need a `DEVELOPMENT_TEAM` selected in Xcode (or set in `ipad/Config/Private.xcconfig`) so Automatic Signing creates the dev cert/profile (`0` valid codesigning identities in keychain yet).
  - **MPVKitLocal build verified (2026-12-20)**:
    - Created slim LGPL-only local SwiftPM wrapper (`ipad/Packages/MPVKitLocal/Package.swift`) + resumable parallel fetch script (`ipad/scripts/fetch-mpvkit.py`) pinned to `mpvkit/MPVKit` **1.1.1** (28 targets, skips `-GPL` duplicates, `Libsmbclient`, and macOS-only `Libluajit`).
    - Downloaded and SHA-256 verified all 28 archives (`352.85 MB` zipped -> **`83 MB`** unpacked `ios-arm64` slices in gitignored `Artifacts/`).
    - **`xcodebuild -project HomeBotCinema.xcodeproj -scheme HomeBotCinema -configuration Debug -destination 'generic/platform=iOS' -derivedDataPath build/DerivedData CODE_SIGNING_ALLOWED=NO build` -> `BUILD SUCCEEDED` in 13 s** (`HomeBotCinema.app` is **`38 MB`**, zero warnings in project Swift files).
    - Note: Metal API Validation flag in the Debug scheme is still awaiting confirmation before running HDR videos.
  - **Phase 0 acceptance status (complete 2026-12-20 on M2 iPad Pro, iPadOS 27.3)**:
    - Build, sign (`Private.xcconfig`), install, and launch via `xcodebuild` + `devicectl`: **PASS**.
    - Local MKV (synthetic HDR10 HEVC Main 10 `yuv420p10le` + DTS + SRT, `2.0 MB`) in `MPVKitLocal` (`mpv v0.42.0-dirty`, `vo=gpu-next`, `gpu-api=vulkan`, `gpu-context=moltenvk`): **PASS**. (Note: synthetic test used SRT because ffmpeg cannot encode PGS bitmaps; PGS will be verified on real media. Also note: MPVKit's iOS build omits Lua, so `osc` and `ytdl` return `option not found` — safely ignore them.)
    - Transparent `WKWebView` over playing video: **PASS** (see-through toggle showed video cleanly underneath web content). Note: `@stremio/stremio-video`'s `ShellVideo.js` already sets `background: transparent` on ancestors and `<body>` when `shell` is active.
    - Real server Cloudflare Access login + `CF_Authorization` readout via `WKHTTPCookieStore`: **PASS** (`GET /api/library -> HTTP 200 application/json`).
    - `mpv` HTTPS/TLS (`gnutls`) + `Cookie: CF_Authorization` header + `?direct=1` rewrite: **PASS for HTTPS/TLS and rewrite** (`TLSCheck` reached `/api/me` over HTTPS via `gnutls` with zero TLS/cert/auth errors and reported `Failed to recognize file format` on the JSON body; `directPlayURL` rewrote `.../video.mp4` -> `.../video.mp4/?direct=1`). Note: `data/cinema.db` currently has `0` indexed library files, and a LAN mock on `192.168.x.x` returned `No route to host` from FFmpeg because iOS Local Network permission has not been prompted/granted yet (important for Phase 5 home mode!).
  - **Phase 1 results (2026-12-21 on M2 iPad Pro, iPadOS 27.3)**:
    - All 6 Phase 1 implementation tasks complete; **`16/16` XCTests passing on device** (`NowPlayingTests` 6, `ServerConfigTests` 4, `ShellBridgeTests` 6).
    - Verified live: `INIT answered`, `mpv 0.42.0 (gpu-next/moltenvk)`, direct playback (no HLS transcode) of 1080p AVC EAC3 and 4K Dolby Vision HDR10+ DDP5.1 streams with `CF_Authorization` cookie, `start=+607` resume, audio/subtitle switching (`aid`/`sid`), pause/resume, skip/recap, and server `nowplaying_plays` logging as `mode=direct`, `source=torrent`.
    - Bugs caught and fixed from live console logs:
      1. `NSNumber(0)/NSNumber(1)` bridged as `Bool` in Swift caused `speed=1` -> `"yes"` and `panscan=0` -> `"no"`; fixed by checking `CFBooleanGetTypeID()` before `as? Bool` in `ShellBridge.toMPVString` and `MPVEngine.toMPVString` (covered in `ShellBridgeTests`).
      2. Ignored `osc` in `ShellBridge.setProp` because MPVKit omits Lua/OSC (`property not found`).
    - Notes: `Admin › Now playing` showed empty after leaving the player because `Reporter.js` sends `/api/nowplaying/stop` on unmount; `Watch stats` only retains plays with `>= 30 s` active watch time; `device` logs `macOS` because `WKWebView` keeps the Safari iPadOS UA (`Macintosh`).
    - Fullscreen preference (user request): moved `.statusBarHidden(true)` and `.persistentSystemOverlays(.hidden)` to the root view in `SceneRoot.swift` and added `UIStatusBarHidden = true` in `Info.plist` (`UIRequiresFullScreen` stays `NO` for Split View / Stage Manager).
  - **Phase 2 results (2026-12-21)**:
    - Native iPad build updated (`17/17` XCTests passed on M2 iPad Pro): re-asserted `AVAudioSession` `.playback`/`.moviePlayback` (no `.mixWithOthers`) + `beginReceivingRemoteControlEvents()` + `[nowplaying]` logs in `NowPlaying.swift`; added `ipad-volume` (off-screen `MPVolumeView` slider) and `ipad-brightness` (`windowScene.screen.brightness`) with `unitDouble` clamping in `ShellBridge.swift`.
    - MetalFX question answered: M2 iPad Pro supports **Apple MetalFX (`MTLFXSpatialScaler`)**, not MLX. The button showed up and failed on iPad because `plugins/metalfx/ui/useMetalFx.js` treated any `chrome.webview` as Mac. Fixed by gating iPadOS on `window.cinemaNative.features.metalfx === true` until Phase 6 implements MetalFX for the mpv render path.
    - Web UI Phase 2 complete: new `plugins/touch/` (`defaultEnabled: true`, `server: null`), touch edits in `find`, `ai`, `skip`, `offline`, `remote` (`iPad (App)` + receiver default off on iPad), `controllers` (hint copy), `src/App/useInterfaceScale.ts` (keeps 100% on iPadOS), `src/App/styles.less` (`data-shell='ipados'` twins), `docs/upstream-touchpoints.md`, `docs/plugins.md`.
    - Checks: `pnpm test` (`37/37` suites, `325/325` tests), `eslint src plugins --quiet` (0 errors), `pnpm check:upstream` (PASS), `boundaries/boot/content_guard` (`12/12` pass), `npx webpack --mode production` (OK in 15.5 s). Note: `pnpm test:server` had 1 failure in the pre-existing untracked `plugins/foryou/test/foryou.nt.js:218` (unrelated to iPad/touch changes).
    - **Server redeployed (2026-12-21)**: `docker compose up -d --build --no-deps homebot-cinema` rebuilt and restarted cleanly (~10 s downtime; `http://localhost:3002/api/me` -> `HTTP 401 application/json`; `touch` and `useMetalFx.js` iPadOS gating verified inside `/var/www/stremio-web/build/v5.0.0-hb-28a78286-mxw74kbn/scripts/`).
    - **`NowPlaying` audio session log verified (2026-12-21)**: Live playback logged `[nowplaying] show ... cat=AVAudioSessionCategoryPlayback mode=AVAudioSessionModeMoviePlayback` (awaiting user confirmation of Control Center card).
    - **MetalFX benchmark & feasibility (2026-12-21, `ipad/HomeBotCinemaTests/MetalFXBenchmarkTests.swift` on M2 iPad Pro `iPad14,3`)**:
      - `MTLFXSpatialScalerDescriptor.supportsDevice(Apple M2 GPU) = true` (Metal 3 / Apple 8, `.private` output textures):
        - `1920x1080 -> 3840x2160` SDR (`bgra8Unorm`, `.perceptual`): **2.496 ms** avg (min 2.423 / max 2.679 ms, 400.6 fps, **6.0%** of 24 fps budget)
        - `1920x1080 -> 2388x1344` SDR (`bgra8Unorm`, `.perceptual`, native 11" panel fit): **0.984 ms** avg (1015.9 fps, **2.4%** of 24 fps budget)
        - `1280x720 -> 2388x1344` SDR (`bgra8Unorm`, `.perceptual`): **0.980 ms** avg (1019.9 fps, **2.4%** of 24 fps budget)
        - `1920x1080 -> 3840x2160` HDR (`rgba16Float`, `.hdr`): **2.783 ms** avg (min 2.758 / max 2.820 ms, 359.3 fps, **6.7%** of 24 fps budget)
      - Why MetalFX is **not** wired onto live video yet (button stays hidden via `useMetalFx.js` + `metalfx: false`): the Mac bridge (`desktop/src-tauri/src/metal/metalfx_bridge.m`) uses `vo=libmpv` + macOS CGL (OpenGL 4.1) + `IOSurface` (`BGRA8Unorm` SDR only). On iPadOS, CGL does not exist, `Libmpv.framework` (`MPVKit 1.1.1`) has **no Metal or Vulkan `mpv_render_context`** (only `opengl`, `d3d11`, `sw`), and OpenGL ES drops 10-bit/HDR video (`mpv-player/mpv#7846`). Current `vo=gpu-next` + MoltenVK owns presentation directly into `CAMetalLayer` (swapchain `2388x1668 @ 2.0x`), preserving 4K Dolby Vision / HDR10+. Options for the user: (a) keep `metalfx` hidden on iPad until Phase 6 builds a custom frame-owning pipeline, or (b) add a `libplacebo` high-quality scaler toggle (`ewa_lanczossharp`) inside `vo=gpu-next` (clearly labeled, not mislabeled as MetalFX).
    - **MetalFX live pipeline IMPLEMENTED & verified (2026-12-21 on M2 iPad Pro `iPad14,3`)**:
      - Built `ipad/HomeBotCinema/Player/MetalFXRenderer.swift` + dual-backend `MPVEngine.swift`: default stays `vo=gpu-next` / MoltenVK (untouched 4K DV/HDR10+); enabling MetalFX switches non-4K streams to `vo=libmpv` (OpenGL ES 3.0) -> `CVPixelBuffer` (`IOSurface`, zero-copy) -> `CVMetalTexture` -> `MTLFXSpatialScaler` (`.private` target) -> `CAMetalLayer`, with `FLIP_Y = 0` and automatic 4K bypass / GLES error fallback.
      - Live pixel readback tests caught and fixed two iOS-specific bugs:
        1. `FLIP_Y` must be `0` (matching Mac's `metalview.rs`; `1` rendered frames upside-down).
        2. Zero-copy `hwdec=videotoolbox` under iOS OpenGL ES corrupts `NV12` / `P010` colors (`top=(0.85,0,0.99)` / flat blue). Switching the MetalFX backend to `hwdec=videotoolbox-copy` keeps hardware VideoToolbox decoding while producing exact colors matching `hwdec=no` (`sdr-vt-copy`: `top=(1.00,0.00,0.00)`, `bot=(0.00,0.00,0.99)`, **3.76 ms**; `hdr10-vt-copy` `p010`: `top=(1.00,0.00,0.28)`, `bot=(0.00,0.20,0.75)`, **3.97 ms**).
      - HDR layer colorspace set to `CGColorSpace.extendedSRGB` (matches `vo=libmpv`'s sRGB gamma TRC without washing out midtones).
      - `ShellBridge.swift` now reports `gpuVideoProcessing`/`metalfx` dynamically from `MetalFXRenderer.isDeviceSupported`, parses `Bool`/`"true"`/`"1"`/`"yes"`, and emits Mac-matching `MetalFXStatus` telemetry (`in_width`, `in_height`, `out_width`, `out_height`, `metalfx_supported`, `metalfx_active`, `last_gpu_time_ms`). `CinemaWebView.swift` passes `metalfx: MetalFXRenderer.isDeviceSupported` to `ipad_shim.js`.
      - Updated `plugins/metalfx/ui/{MetalFxStatsOverlay.js,Settings.js}` labels for iPadOS (gated on `window.cinemaNative.platform === 'ipados'`; cosmetic update awaiting next approved server redeploy).
      - XCTest suite on M2 iPad Pro: **`24/24` passed** (`MetalFXBenchmarkTests` 1, `MetalFXTests` 6 incl. `testRapidBackendSwitchingDoesNotCrash`, `NowPlayingTests` 6, `ServerConfigTests` 4, `ShellBridgeTests` 7).
      - Live `SIGSEGV` caught & fixed (2026-12-21): toggling MetalFX during an active `loadfile` crashed with signal 11 because `switchBackend` called `mpv_terminate_destroy(oldHandle)` while `eventQueue` was still blocked in `mpv_wait_event` (and `observe()` captured a raw `mpv` handle outside `cmdQueue`). Fixed with `EventLoopToken` (`cancel()` + `mpv_wakeup()` + `done.wait()` before `detach`/`mpv_terminate_destroy`, also in `deinit`) and routing `observe()` through `withMPV`.
      - Instant toggle + fast-seek fix (2026-12-21): booted `MPVEngine` directly into `vo=libmpv`/MetalFX (passthrough when OFF) so toggling AI upscaling flips a boolean with `switches=0` (exact Mac parity; zero reload, zero MoltenVK 165 MB teardown/restart). Dolby Vision Profile 5 (`colormatrix == "dolbyvision"`) still auto-switches to `gpu-next`/MoltenVK for `libdovi` reshaping. Added RAM cache and keyframe seek options (`cache=yes`, `demuxer-max-bytes=256MiB`, `demuxer-max-back-bytes=128MiB`, `demuxer-readahead-secs=60`, `hr-seek=no`). Verified `24/24` XCTests pass on M2 iPad Pro (`switches=0`).
- MPVKit version / variant (GPL or LGPL) / render path used:
  - Latest release: **`mpvkit/MPVKit` `1.1.1`** (published 2026-12-14), bundling **mpv v0.42.0**, **FFmpeg n9.1**, `MoltenVK 1.4.2`, `Libplacebo 7.387.0`, `Libdovi 3.3.2`, `Libdav1d 1.5.3`, `Libass 0.17.5`.
  - Verified slices in `Libmpv.xcframework.zip` (via HTTP Range zip directory read): `ios-arm64`, `ios-arm64_x86_64-simulator`, `ios-arm64_x86_64-maccatalyst`, `macos-arm64_x86_64`, `tvos-arm64_arm64e`, `tvos-arm64_x86_64-simulator`, `xros-arm64`, `xros-arm64-simulator`.
  - Variant selected in `project.yml`: **`MPVKit` (LGPL v3.0)** (avoids `Libsmbclient` / GPL v3.0). **Note on licensing**: this repo's `LICENSE.md` is GPL-2.0 (`package.json`: `"license": "gpl-2.0"`), and MPVKit's own `LICENSE` is **LGPL v3.0** (`MPVKit-GPL` is GPL v3.0). Personal/household builds are unaffected; clarify licensing if binaries are ever redistributed publicly (GPL-2.0-only vs LGPL v3 / GPL v3).
  - Render path (from `MPVKit`'s `Demo/Demo-iOS/Demo-iOS/Player/Metal/`): `CAMetalLayer` subclass (`CinemaMetalLayer`, ignores `1x1` `drawableSize` writes and routes `wantsExtendedDynamicRangeContent` to the main thread) with `vo=gpu-next`, `gpu-api=vulkan`, `gpu-context=moltenvk`, `wid` set to the layer pointer, `hwdec=videotoolbox` on device (`no` on simulator). Demo warns to disable **Metal API Validation** in the Xcode Run scheme to avoid MoltenVK crash on HDR video (`KhronosGroup/MoltenVK#2226`). OpenGL ES path (`GLKView` + `vo=libmpv`) explicitly warns it cannot play 10-bit videos on iOS/tvOS (`mpv-player/mpv#7846`).
  - Note: MPVKit's README states it is "only suitable for learning `libmpv` and will not be maintained too frequently" and mentions `AetherEngine` as an alternative. Keeping MPVKit per plan pending the Phase 0 runtime test.
- AVURLAsset header option works? (6.5 / 5.6):
  - `AVURLAssetHTTPHeaderFieldsKey` is **private/undocumented API**. In Phase 4 `AVEngine.swift` uses the **public, documented** `AVURLAssetHTTPCookiesKey` instead, creating domain- and `secure`-scoped `HTTPCookie` objects strictly for the stream URL's host so `AVFoundation` never leaks auth cookies across redirects while keeping native kernel/MediaServer range fetching. (Verify on device against both local HTTP and Cloudflare HTTPS, and check AirPlay to Apple TV with `CF_Authorization` vs signed `/api/downloads/link/:id` links.)
- Phase 4 results (2026-12-21):
  - **Server S2**: added `server/db.js` migration v6 (`media_codec_info`), `server/media_info.js` (`parseFfprobeJson` with `dv`/`hdr10`/`hlg` detection, `isInsideRoots` guard, `(path, mtime_ms, size)` SQLite cache, concurrent probe deduplication), `DownloadsManager.resolveMediaPath`, route `GET /api/downloads/info/:id` in `http_server.js` (login required, `Cache-Control: private, no-store`), and `server/test/media_info.nt.js`.
  - **Native iPad**: added `SubtitleOverlayView.swift` (SRT/VTT cue parser, `sub-scale`/`sub-pos`/`sub-delay`/`sub-color`/`sub-back-color`/`sub-border-color`), `AVEngine.swift` (`AVPlayerBacking` protocol + `SystemAVPlayerBacking`, `mpv-version = "0.40.0"`, full §6.5 property emulation, `track-list` 1-based, sidecar subtitle selection, `AVPictureInPictureController` with `canStartPictureInPictureAutomaticallyFromInline = true`, `allowsExternalPlayback = true`, 5 s `readyToPlay` fallback trigger), `EngineChooser.swift` (handles `/api/downloads/stream/lf_<id>` with or without `/video.mp4/?direct=1`, S2 codec matrix, offline extension/codec chooser, HLS fallback URL builder), and `HybridPlayerEngine.swift` (coordinates `MPVEngine` + `AVEngine`, single mpv fallback per URL, `AVRoutePickerView` picker, `routeChangeNotification` HLS fallback for AirPlay on mpv streams).
  - **Wiring**: `ShellBridge.swift` handles `ipad-pip-toggle`, `ipad-airplay-pick`, `HybridPlayerEngine` loading & MetalFX forwarding; `CinemaWebView.swift` flips `pip: true, airplay: true`; `SceneRoot.swift` keeps playing in `.background` when PiP or AirPlay is active.
  - **Web**: added `plugins/touch/ui/IpadPlaybackMenuItems.js` (slot `playerMenuItems`, gated on `isIpadApp()` + `features.pip`/`features.airplay` via `ipadPlaybackFeatures` in `detect.js`) and Jest assertions in `plugins/touch/test/touch.spec.js`.
  - **Checks**: M2 iPad Pro XCTests **`59/59` passed** (`AVEnginePropertyTests` 4, `EngineChooserTests` 6, `SubtitleOverlayTests` 3 + 46 prior); Node tests **`35/35` passed** (`media_info.nt.js`, `downloads_direct.nt.js`, `auth.nt.js`, `boot.nt.js`, `boundaries.nt.js`, `content_guard.nt.js`); Jest (`touch.spec.js` + `subtitlesMatcher.spec.js` standalone in 0.8 s; 36/37 suites passed on first parallel run while Xcode compiled); `eslint src plugins --quiet` 0 errors; `pnpm check:upstream` PASS. Pending user approval to redeploy `homebot-cinema` for live Phase 4 on-device testing.
- Home-mode cookie hand-over on iPadOS WebKit (4.4):
  - Implemented `HomeMode.swift` (port of `desktop/src-tauri/src/home.rs`) + `HomeModeTests.swift` (`6/6` ported tests pass; `30/30` total XCTests pass on M2 iPad Pro).
  - Live test on M2 iPad Pro (2026-12-21): `HomeModeWatcher` detected the local LAN server after 2 probes, switched from public origin to local origin, handed over `CF_Authorization` via `document.cookie` on `attempt 1`, and reloaded straight into the signed-in local app (`[shell] INIT answered` + `[shell] app-ready`, user logged into profile cleanly). **VERIFY answered**: iPadOS WebKit accepts the same `document.cookie` hand-over for IP hosts as macOS! (Never store private hostnames/IPs here.)
  - Bug caught during implementation: `HomeMode.freshLocalCookie` default argument touched `WKWebsiteDataStore.default()` off the main thread when called from `async let` (`EXC_BREAKPOINT` in `WebKit::runInitializationCode`). Fixed by resolving `WKWebsiteDataStore.default().httpCookieStore` inside `MainActor.run`.
- S1: existing route reused, or new route added?:
  - Checked `server/profile_routes.js` and `server/watch_history.js`: **no per-videoId progress endpoint exists**. `POST /api/sync/library` overwrites whole stremio-core `library` / `library_recent` JSON blobs in `profile_blobs`. Added **`POST /api/offline/progress`** to plugin `offline` (`plugins/offline/server/index.js`) merging newer timestamps into `library_recent` (and `library` if present), with `requireProfile`, `notKids`, max 200 items, `videoId` validation, and `Cache-Control: private, no-store` (+ test in `plugins/offline/test/offline.nt.js`).
- Phase 3 results (2026-12-21):
  - Native iPad implementation complete: `OfflineItem.swift`, `OfflineRules.swift` (2 GB `keepFree` reserve), `DownloadManager.swift` (background `URLSession`, `resumeData` + HTTP Range append fallback, redirect blocking, captive-portal/sign-in detection, cellular toggle, cookie refresh, completion notifications), `OfflineStore.swift` (iCloud backup exclusion on `Documents/HomeBot Cinema`, Files sharing, unreadable-JSON backup, subtitles, posters, 60 s waiting poller, `progress-queue.json`), `OfflineLibraryView.swift`, `OfflinePlayerView.swift` (dedicated `MPVEngine`, `loadLocalFile` with `http-header-fields=""` + `sub-auto=fuzzy`, 10 s progress save, auto-play next episode), `AppDelegate.swift`, `ShellBridge`/`CinemaWebView`/`AppState`/`SceneRoot` wiring (`offlineBridge: true`, `backgroundDownloads: true`, `⌘8` On this iPad menu command).
  - Web: added `IPAD` word set in `plugins/offline/ui/logic.js` (`MAC` strings unchanged) + Jest assertions.
  - Checks: M2 iPad Pro XCTests **`46/46` passed** (`HomeModeTests` 6, `MetalFXBenchmarkTests` 1, `MetalFXTests` 6, `NowPlayingTests` 6, `OfflineRulesTests` 16, `ServerConfigTests` 4, `ShellBridgeTests` 7); node tests **`29/29` passed** (`offline.nt.js`, `browser.nt.js`, `boundaries.nt.js`, `boot.nt.js`, `content_guard.nt.js`); Jest **`50/50` passed** (`offline.spec.js`, `browser.spec.js`); `eslint plugins/offline --quiet` 0 errors; `pnpm check:upstream` PASS.
  - **Server redeployed (2026-12-21)**: `docker compose up -d --build --no-deps homebot-cinema` (~10 s restart, Transmission untouched). `GET /api/me` and `POST /api/offline/progress` return `HTTP 401 application/json`; deployed bundle verified with `Download to iPad` and `iPadOS Native`. Full checks: `pnpm test` (`37/37`, `325/325`), `eslint src plugins --quiet` (0 errors), `pnpm check:upstream` PASS, `pnpm test:server` (only pre-existing failure in untracked `plugins/foryou`). Ready for Phase 3 end-to-end manual check on iPad.
- Open questions for the user:
  1. **Run target for Phase 0**: Should I install the iOS 26.5 Simulator runtime (note: `/` has only **18 GiB free**, and the runtime is ~8–10+ GB), or do you want to plug in a real iPad / free up disk space first? (A real iPad is also required for HDR/10-bit/VideoToolbox and the later PiP/AirPlay/background-download checks.)
  2. **Fetching MPVKit 1.1.1**: GitHub release asset downloads are currently ~20–130 KB/s (vs ~9.5 MB/s elsewhere), and SPM pulls both LGPL and `-GPL` binary targets (~40 archives, >250 MB). How would you like to proceed:
     - (a) Generate a slim local wrapper `Package.swift` under `ipad/` that lists **only** the LGPL binary targets `MPVKit` needs (drops all `-GPL` duplicates and `Libsmbclient` / `Libluajit` on iOS), and fetch them with resumable parallel downloads (verifying MPVKit's SHA-256 checksums)?
     - (b) Wait for standard SPM resolve over a faster network/VPN?
     - (c) Keep `MPVKit` as-is vs switch to `VLCKit 4`?
  3. **Xcode `swift-select` / project location**: OK to keep passing `DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer`, or would you prefer switching system `xcode-select`? (I did not touch system config.)
  4. **License note**: This repo is GPL-2.0 while `MPVKit` 1.1.1 is LGPL v3.0 (and `MPVKit-GPL` is GPL v3.0). Fine for personal/household builds — confirm whether public binary redistribution is ever planned (note section 1 already excludes App Store).
  5. **Metal API Validation**: Want me to disable Metal API Validation in the XcodeGen Debug Run scheme (recommended by MPVKit for HDR MoltenVK playback)?

---

## Appendix A: quick reference of server routes the app calls

| Route | Method | Auth | Used for |
|---|---|---|---|
| `/api/me` | GET | none needed (401 counts as reachable) | reachability probe |
| `/api/downloads/stream/lf_<id>/video.mp4/?direct=1` | GET (Range) | `CF_Authorization` | direct play and offline download |
| `/api/offline/fetch` | POST | page does this, not the app | ask the server to get a title |
| `/api/offline/videos?ids=` | GET | `CF_Authorization` | waiting titles status |
| `/api/offline/subtitles/<fileId>?langs=` | GET | `CF_Authorization` | list subtitle keys |
| `/api/offline/subtitles/<fileId>/<key>` | GET | `CF_Authorization` | fetch one subtitle |
| `/api/downloads/info/:id` | GET | `CF_Authorization` | NEW (S2): codecs for engine choice |
| offline progress (S1) | POST | cookies of the page | NEW or existing: offline watch progress |

## Appendix B: files in the Mac app and their Swift counterparts

| Mac (`desktop/src-tauri/src/`) | Lines | iPad (`ipad/HomeBotCinema/`) |
|---|---|---|
| `server.rs` | 140 | `Server/ServerConfig.swift` |
| `home.rs` | 348 | `Server/HomeMode.swift`, `Server/AccessCookie.swift` |
| `shell_shim.js` | 186 | `Web/Scripts/ipad_shim.js` |
| `shell.rs` | 470 | `Web/ShellBridge.swift`, `Player/PropertyCoalescer.swift` |
| `mpv.rs`, `glview.rs`, `metalview.rs` | 860 | `Player/MPVEngine.swift`, `Player/VideoHostView.swift` |
| `offline.rs` | 1895 | `Offline/*.swift` |
| `nowplaying.rs` + `nowplaying_bridge.m` | 420+ | `System/NowPlaying.swift` |
| `gamepad.rs` + `gamepad_bridge.m` + `gamepad_shim.js` | 203+1567 | `System/GamepadBridge.swift` + `Web/Scripts/gamepad_shim.js` (copy) |
| `main.rs` (menus, start-up) | 878 | `App/*.swift`, `System/KeyCommands.swift` |
| `dist/setup.html` | | `Server/SetupView.swift` |
| `dist/offline.html` | | `Offline/OfflineLibraryView.swift`, `Offline/OfflinePlayerView.swift` |
