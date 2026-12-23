# AI assistants (MCP)

Ask Claude, Gemini or another assistant to search, recommend, save and download titles on your server, and, if you allow it,
what you are in the middle of, what airs next and what you have watched.

Hostnames below are placeholders: `cinema-mcp.example.com` is a **second** hostname used only by assistants.

## 1. Cloudflare

Do these **in this order**: the interface's static files rely on Access, so the hostname must never be routed without it.

1. **Access:** a new self-hosted application for the whole `cinema-mcp.example.com` hostname, with an Allow policy naming
   the same emails (or fewer).
2. In that application turn **Managed OAuth** on and allow these redirect URIs:
   - `https://claude.ai/api/mcp/auth_callback` (Claude on the web, desktop and phone)
   - Gemini's callback addresses, which you only see once you try to connect: [Connecting the Gemini app](#connecting-the-gemini-app)
   - loopback / localhost clients only if a command-line tool on a computer should connect
3. Copy the application's AUD tag. Token lifetime 15 minutes and grant session 2 weeks are sensible (assistants ask you
   to sign in again when the grant session ends).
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

**An assistant on the home network** (optional) can skip Cloudflare: set `MCP_LOCAL_TOKEN` to a random key of 32 characters
or more, and have it call `/api/mcp` on the server's own address with `Authorization: Bearer <key>`. It acts as the first
`ADMIN_EMAILS` login, so it can do whatever that login's link below allows. The key opens nothing else, and requests
arriving through Cloudflare are refused.

## 3. Link a profile

In the app: Settings, **AI assistants**, *Link this profile*. Then switch on downloading or following if wanted.

*Let it see what you watch* (off by default) allows `continue_watching`, `upcoming_episodes` and `watch_history`.
`continue_watching` also lists a show you finished an episode of once a newer one airs. What they
return goes to the assistant's company as part of the chat. History is what the app's play log kept (30 s of real watching or
more, `nowplaying` plugin) together with the synced library, so it also works without that plugin, with less detail. Titles
only saved and Locked folder playback are not in it.

An assistant that was connected before a tool was added may still show the old list: refresh the connector (do not remove and
add it again, which can change a Gemini connector's address).

## 4. Connect the assistant

- **Claude:** Customize, Connectors, Add custom connector, the `MCP_URL`, then sign in.
- **Gemini app:** add a custom connector with the same URL (availability depends on your account and country); the first
  attempt is refused until you [allow its address](#connecting-the-gemini-app).
- **Gemini CLI:** in `~/.gemini/settings.json`: `{ "mcpServers": { "cinema": { "httpUrl": "<MCP_URL>" } } }`, then `/mcp auth cinema`.
- **Claude Code:** `claude mcp add --transport http cinema <MCP_URL>`, then `/mcp` to sign in.

The two command-line tools also need the loopback / localhost option from section 1.

### Connecting the Gemini app

Gemini's callback address is specific to the Google account, so it can only be allowed after you have seen it.

1. In Gemini, add a custom connector with your `MCP_URL`. It fails with *The Google redirect URL was rejected by the
   server* and asks for a client ID and secret. You need neither.
2. Press **Copy redirect URI** in that window. It looks like
   `https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-<id>`.
3. In the Access application, add that id to Managed OAuth's allowed redirect URIs in each host and path form
   [Google lists](https://developers.google.com/connected-apps/mcp/oauth), keeping the addresses already there:

   ```
   https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-<id>
   https://oauth-redirect.googleusercontent.com/a/user_bound_custom-mcp-<id>
   https://oauth-redirect-sandbox.googleusercontent.com/r/user_bound_custom-mcp-<id>
   https://oauth-redirect-sandbox.googleusercontent.com/a/user_bound_custom-mcp-<id>
   https://oauth-redirect-test.googleusercontent.com/r/user_bound_custom-mcp-<id>
   https://oauth-redirect-test.googleusercontent.com/a/user_bound_custom-mcp-<id>
   ```

4. Connect again, leaving Client ID and Client secret blank, and sign in.

Add these exact addresses, not Google's `/*` patterns: a pattern lets any app that signs in through Google register, and
one mistaken approval would give it the tools. Another person's Gemini has a different id, so repeat the steps for them. If
a connector you removed and added again is refused, copy the address again.

Keep the write tools (`add_to_library`, `download_title`, `follow_show`) on "ask first".

If sign-in works but calls never arrive, look at Cloudflare's Security Events for the hostname: bot-blocking rules can
answer an assistant's requests before they reach the server.
