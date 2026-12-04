# HomeBot Cinema desktop app (macOS)

A Tauri window that opens **your** HomeBot Cinema server, with libmpv drawing the video underneath the web UI. It plays files
as they are (HEVC, AV1, Dolby/DTS audio, embedded subtitles) instead of asking the server to transcode.

## Use it
1. Download the `.dmg` from the [latest release](https://github.com/Kanakjr/homebot-cinema/releases/latest) (Apple Silicon, macOS 12+).
2. Nothing else to install: libmpv and its libraries are bundled in the app (`scripts/bundle-libmpv.py`; building needs Homebrew `mpv`).
3. Drag the app to Applications. It is not notarized yet: right-click → Open the first time.
4. Enter your server's address when asked, then sign in. Both are remembered.
   Menu bar → **Server → Change Server…** switches servers.

Optional second field: a **home-network address** (for example `http://localhost:3002` or `http://192.168.1.20:3002`). When
it answers, the app uses it directly instead of going out through the internet and back. Plain `http` is accepted only for
local addresses; everything else must be `https`.

## On this Mac (downloads to watch offline)
For travel: download titles while you have a connection, watch them later without one.
- On any title page, **⬇ Download to Mac** in the "On your server" bar: the movie, the episode open, or a season's aired
  episodes. On a title in **On server**, also **⬇ Download to Mac** (a movie, or the season shown) or **Download** on one
  file row. The top bar's download icon (or **Go → On This Mac**, ⌘8) opens the downloads page; it shows progress, pause
  and cancel.
- A title the server does not have yet is fetched there first, the way Sentinel does it (stream addon, the quality profile
  picked in the bar, a release with live peers, Transmission; plugin `offline`, `POST /api/offline/fetch`). The Mac lists
  it as waiting ("On the server · 42%"), asks the server every minute (`/api/offline/videos`) while the app is open, and
  downloads it once it is in the library. The office Mac never torrents. Removing a waiting title only forgets it on the
  Mac; the server keeps it. If the server stops knowing about it for 10 minutes, it fails with "download it again".
- Subtitles: each download saves the profile's subtitle language and English beside the video (`<name>.eng.srt`): first the
  files that came with the release, otherwise the household's subtitle addons, asked with the file's hash so the timing
  fits. The offline player turns the profile's language on (or keeps subtitles off, as the profile does) and lists them as
  "English · Saved". A subtitle that cannot be fetched never stops the video; it is tried again when the library is next
  opened.
- Downloads run in the app, not the page: they keep going while you browse, survive dropped Wi-Fi (retry with backoff, then
  resume from where they stopped with an HTTP `Range` request), and continue after the app is restarted. The Mac does not
  sleep while one runs (`caffeinate -i`). Two run at a time. 1 GB of disk is always left free.
- If the server can't be reached when the app starts, it opens **On this Mac** instead. Playback there uses the same mpv
  player (audio and subtitle menus, ±10 s, fullscreen, resume where you stopped, next episode plays by itself).
- Files go to `~/Movies/HomeBot Cinema/` (`Movies/<Title (Year)>/`, `TV/<Show>/Season NN/`) under their original names, so
  other players open them too. The list, watch positions and posters are in the app's data folder (`offline/library.json`).
- A hotel Wi-Fi login page or an expired Cloudflare sign-in is never saved as video: any redirect, 401/403 or HTML answer
  stops the download with "sign-in needed". Sign in (to the Wi-Fi, then to Cinema) and open the library: it continues.
- Waiting titles move on only while the app runs (and is signed in). Watch progress made offline stays on the Mac. The
  Locked folder is never offered. App 0.2.0 shows only the library buttons; an older server keeps waiting titles waiting.
- The buttons come from the `offline` plugin (web UI); the page sends file ids and video ids only
  (`offline-add`/`offline-sync`/`offline-cancel`/`offline-open` over the shell bridge), never URLs or paths. In a web
  browser the same buttons download into the browser instead (plugin `offline`, `plugins/offline/AGENTS.md`).

## How it works
- `src-tauri/src/main.rs`: window, menu, first-run flow. `server.rs`: the chosen server (`server.json` in the app's config
  folder), address checks, and the permission for that one origin to call the shell bridge.
- `shell.rs` + `shell_shim.js`: the "shell" protocol the web player already speaks. `window.qt` is defined so the player skips
  the server probe/transcode and hands mpv the original stream (`?direct=1` on same-origin media URLs).
- `mpv.rs` + `glview.rs`: libmpv bound at run time; frames rendered into a layer beneath the transparent web view, so
  fullscreen and resizing work in one window.
- `home.rs`: home mode (switches between the public and the home-network address, handing the sign-in across).
  A switch reloads the page (it keeps the current route), so it leaves the home address only after 3 failed probes in a
  row (~9 s) and, after such a fallback, waits 1 min (doubling per repeat, up to 20 min) before going back.
- `gamepad.rs` + `gamepad/gamepad_bridge.m` + `gamepad_shim.js`: game controllers (Xbox, PlayStation, MFi, Siri Remote).
  - **Reading:** done natively with Apple's GameController framework, polled at 60 Hz. Input arrives only while the app is in front.
  - **Mapping:** the shim turns presses into the key presses and shell media keys the web UI already understands, using a layout people can change in Settings > Controllers (plugin `controllers`).
  - **Gamepad API:** the shim serves `navigator.getGamepads()` for the web UI's own gamepad support. WebKit's built-in Gamepad API stays idle, because it would deliver every press twice.
- `nowplaying.rs` + `nowplaying/nowplaying_bridge.m`: system "Now Playing" integration.
  - Registers the app with macOS `MPNowPlayingInfoCenter` and `MPRemoteCommandCenter` while video plays.
  - Routes hardware media keys (Play/Pause, Previous/Next track, Seek), AirPods stem squeezes, Touch Bar scrubbers, and Control Center media widgets directly to mpv and the web player instead of hijacking Music.app.
- `dist/setup.html`: the first-run page.

The page is remote content, so: mpv scripts and ytdl are off, `mpv-command` is limited to `stop` and http(s) `loadfile`,
only the chosen origin may call `shell_ipc`, and mpv never writes a log file against a logged-in origin (it would record
the Cookie header).

## Build
```sh
cargo test --no-default-features --manifest-path src-tauri/Cargo.toml   # address checks

# 1. Public release build (shows setup wizard on first run to prompt user for server):
zsh scripts/package-dmg.sh                                              # release/HomeBot-Cinema-<version>-arm64.dmg (+ .sha256)
VERSION=1.2.0 zsh scripts/package-dmg.sh                                # version from a tag

# 2. Private/household build (bakes in public and local URLs, skips first-run wizard):
# First, rebuild frontend assets if UI or plugins changed:
npx webpack --mode production
# Package with both public HTTPS origin and optional local LAN origin:
CINEMA_ORIGIN=https://your-host CINEMA_LOCAL_ORIGIN=http://localhost:3002 zsh scripts/package-dmg.sh
```

### Build Environment Flags
- **`CINEMA_ORIGIN`**: Public HTTPS address (e.g. `https://cinema.example.com`). When omitted, defaults to `https://cinema.example.com`, which deliberately presents the "Connect to your server" setup wizard on first run. Baking this in skips the setup screen and registers the origin for `shell_ipc` in `capabilities/remote.json`.
- **`CINEMA_LOCAL_ORIGIN`**: Direct home-network address (defaults to `http://localhost:3002`). When reachable, the desktop app talks directly to this local address instead of routing video streams through Cloudflare. Pass `none` to disable home mode.
- **Frontend bundling**: Always run `npx webpack --mode production` before packaging if any web files or UI plugins (`plugins/*/ui/`) have been created or modified, ensuring the server or bundled assets include all plugin chunks.
- For this specific installation's exact URLs and build command, see `data/LOCAL.md`.

Needs Rust and macOS. CI does the same on every change here, and attaches the DMG to the GitHub Release when you push a tag
(`git tag v1.2.0 && git push origin v1.2.0`); see `.github/workflows/desktop.yml`.

Development: `scripts/spike.sh` builds and runs a dev build with a file-based test channel (`dev-tools` feature, never in
releases); `spike.sh run setup` starts it on the first-run page with a scratch config folder.

## Known limits
- Apple Silicon only; ad-hoc signed, not notarized; libmpv is bundled from the build machine's Homebrew (~34 MB DMG).
- A hidden or minimized window drops frames (audio continues): the player pauses on minimize.
- OpenGL is deprecated on macOS (still works); libmpv has no Metal render API yet.
- Windows and Linux are not started: see `docs/native-apps.md`.
