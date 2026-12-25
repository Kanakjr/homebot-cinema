# Plugin `homebot`

A small remote for the HomeBot app: one route, `POST /api/homebot` with `{ do, ... }`. Off by default.

- **Sign-in**: only `MCP_LOCAL_TOKEN` opens it (`server/auth.js`), only on this exact path, never through Cloudflare. The route
  also checks `req.login.boundTo`, so a browser session cannot use it.
- **Who**: the profile linked under Settings, AI assistants (plugin `mcp`, `linkOf`). `home` needs that link's "what you watch"
  switch and `save` its saving switch. A kids profile gets kid-safe titles only.
- **What** (`server/actions.js`): `home`, `foryou`, `saved`, `search`, `title`, `screens`, `play`, `control`, `save`, `dismiss`.
  Nothing downloads or deletes. No stream links, file names, paths or emails are returned.
- **Playing**: `play` sends the `remote` plugin's `playTitle` command; the screen picks the best version itself, with the same
  one-click Play as the title page. There is no skip command: `screens`
  returns the intro, recap and credits times the `skip` plugin knows, and the app seeks to the end of one.
- `foryou`, `skip` and `mcp` are looked up when called, since plugins load one after another.
- Tests: `test/homebot.nt.js`.
