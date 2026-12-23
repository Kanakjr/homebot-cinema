# Plugin `companion`: HomeBot Companion bridge and the player's Home panel

The companion is a separate service (not in this repo) that drives the room lights and a desk board.

- Needs plugin `remote`: it reads the cast targets' now-playing state through `remote`'s exported
  `registry` (`attachControllerStream` with an in-memory sink) and sends commands with `registry.sendCommand`.
  So the lights follow only screens with the remote receiver on (default: the Mac desktop app).
- Dials **out** to the companion (`COMPANION_HOST`:`COMPANION_PORT`, default `host.docker.internal:8345`)
  over TCP, newline JSON, role `cinema`, `COMPANION_TOKEN`.
- Picks the target that is playing (then paused), sticky while it stays active; sends `np` on every change and
  `{"t":"np","state":"idle"}` when nothing plays. Commands accepted: pause, resume, seek {timeMs}, setVolume {volume}, next.
- **Home panel** (`ui/HomeControl.js`, slot `playerControls`): the companion owns the logic. It sends
  `{"t":"home", available, auto, hold, level, scene, scenes}` on connect and on change (scenes carry their swatch
  `color`); the plugin sends back `{"t":"home", auto}`, `{"t":"home", scene}` or `{"t":"home", level}` (dimmer,
  1-100, keeps the colour). The dimmer is hidden for a companion that sends no `level`. Routes `GET/POST /api/companion/home`, admin only. The button is hidden until a
  companion that sends `home` with `available: true` is connected.
- Tests: `test/companion.nt.js` (bridge with a fake registry and a real local socket, routes), `test/companion.spec.js` (UI).
