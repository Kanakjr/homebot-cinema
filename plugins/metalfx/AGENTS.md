# Plugin: metalfx

On-device picture enhancement for the HomeBot Cinema native apps (macOS desktop and iPad).

## What it does
- Detects macOS native desktop execution environment (`window.__TAURI__`, `window.chrome?.webview`, or `platform.shell`).
- Adds an upscaler button to the player's control bar (`slot playerControls`): white, full strength with a dot when on, dimmed when off or for native 4K. It opens the panel below. The on/off state is shared between the button and the panel.
- Adds the interactive **Live GPU Telemetry & Settings** panel overlay (`slot playerOverlays`) with click-outside auto-dismiss.
- Interacts with the native macOS layer (`desktop/src-tauri/src/metal/` and `src/metalview.rs`) via Shell Protocol (`metalfx-set-upscale`, `metalfx-get-status`, and `metalfx-status-changed`).
- Adds a **MetalFX 4K Upscaler** section to Settings (`slot settingsSections`) with hardware detection and benchmark statistics.
- Exposes `GET /api/metalfx/status` for backend status and telemetry.

## iPad app chain (SDR)
The native side lives in `ipad/HomeBotCinema/Player/` (`MetalFXRenderer`, `UpscalePipeline`, `UpscaleShaders`):
- 1280 px and smaller: Apple's low-latency AI scaler (iOS 26+, where the device supports the size) → bilinear to screen → sharpen + dither.
- Larger: MetalFX spatial → sharpen + dither. HDR: MetalFX only, unchanged.
- SDR is processed in a 16-bit surface with mpv `deband` on. Panel fields `ai_scale` and `sharpness` and the message
  `metalfx-set-sharpness` are optional: the UI hides the control when the app does not report it.
- `ipad/scripts/upscale-bench/main.swift` runs the same chain on still frames on a Mac. Do not put MetalFX or NIS after
  the AI scaler: both scored worse against the 1080p originals.

## Layout
| File | Role |
|---|---|
| `plugin.json` | Plugin manifest (id: `metalfx`) |
| `README.md` | Comprehensive architectural and benchmark documentation |
| `server/index.js` | Server routes (`/api/metalfx/status`) |
| `ui/index.js` | UI slots (`playerControls`, `playerOverlays`, `settingsSections`) |
| `ui/useMetalFx.js` | Hook managing native desktop IPC, live telemetry polling, and state |
| `ui/MetalFxButton.js` / `.less` | Button in the player's control bar (`playerControls`) |
| `ui/MetalFxStatsOverlay.js` | Interactive toggle & live telemetry overlay panel (`playerOverlays`) |
| `ui/MetalFxStatsOverlay.less`| Glassmorphic styling for telemetry overlay |
| `ui/Settings.js` | Settings section for MetalFX options and benchmark stats (`settingsSections`) |
| `ui/Settings.less` | Settings panel styling |
| `test/metalfx.nt.js` | Backend node:test suite (runs under `pnpm test:server`) |
| `test/metalfx.spec.js` | Frontend Jest test suite (runs under `pnpm test`) |

## Boundaries
- Follows HomeBot Cinema plugin rules: core never imports `plugins/metalfx/*`.
- Server code uses only `ctx` and `server/sdk.js`.
- Never imports other plugins.
