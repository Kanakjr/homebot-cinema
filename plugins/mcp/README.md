# AI assistants (MCP)

Ask Claude, Gemini or another assistant to search, recommend, save and download titles on your server.

Hostnames below are placeholders: `cinema-mcp.example.com` is a **second** hostname used only by assistants.

## 1. Cloudflare

Do these **in this order**: the interface's static files rely on Access, so the hostname must never be routed without it.

1. **Access:** a new self-hosted application for the whole `cinema-mcp.example.com` hostname, with an Allow policy naming
   the same emails (or fewer).
2. In that application turn **Managed OAuth** on and allow these redirect URIs:
   - `https://claude.ai/api/mcp/auth_callback` (Claude on the web, desktop and phone)
   - the callback address Gemini shows when you add the connector (one per Google account)
   - loopback / localhost clients only if a command-line tool on a computer should connect
3. Copy the application's AUD tag. Token lifetime 15 minutes and grant session 2 weeks are sensible.
4. **Tunnel:** route the hostname to the app. Where your tooling allows it, limit the rule to the path `^/api/mcp$` and
   answer `http_status:404` for the rest (the app already refuses that AUD's tokens on every other path).

## 2. Server

Real environment variables (the sign-in check does not read `data/plugins.json`; with Docker, pass them in the compose file).
Never put that AUD in `CF_ACCESS_AUD`, which would open the whole app to assistants:

```
CF_ACCESS_AUD_PATHS=<that AUD>=/api/mcp
MCP_URL=https://cinema-mcp.example.com/api/mcp
```

Switch the plugin on in Admin, Plugins (or `data/plugins.json`) and restart.

## 3. Link a profile

In the app: Settings, **AI assistants**, *Link this profile*. Then switch on downloading or following if wanted.

## 4. Connect the assistant

- **Claude:** Customize, Connectors, Add custom connector, the `MCP_URL`, then sign in.
- **Gemini app:** add a custom connector with the same URL (availability depends on your account and country).
- **Gemini CLI:** in `~/.gemini/settings.json`: `{ "mcpServers": { "cinema": { "httpUrl": "<MCP_URL>" } } }`, then `/mcp auth cinema`.
- **Claude Code:** `claude mcp add --transport http cinema <MCP_URL>`, then `/mcp` to sign in.

Keep the write tools (`add_to_library`, `download_title`, `follow_show`) on "ask first".

If sign-in works but calls never arrive, look at Cloudflare's Security Events for the hostname: bot-blocking rules can
answer an assistant's requests before they reach the server.
