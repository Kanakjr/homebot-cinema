# MCP plugin (plan)

> **Status (2026-12-23):** live. The sync fix (6.1), the plugin and the core changes (4, 6) are deployed behind their own
> hostname, and Claude and Gemini have both connected. No real download or follow has been run through an assistant.
> **Goal:** talk to Claude, Gemini or another assistant about titles, save them, **download them** to the server and follow
> shows, signed in through the same Cloudflare Access that protects the app.

**What changed from the proposal below** (the plugin's `AGENTS.md` and `README.md` are current):

- Nine tools, not four: `search_titles`, `discover_titles`, `similar_titles`, `get_title`, `list_library`, `get_downloads`,
  `add_to_library`, `download_title`, `follow_show`.
- `download_title` (one movie or episode) follows the Save button's rule: any adult profile, behind its own switch on the
  link, off by default, 10 a day. It also saves the title to the profile.
- `follow_show` also takes up to three whole seasons, counting the episodes first and starting only on `confirm: true`.
- Other assistants use the same endpoint and sign-in; each needs its callback address allowed in the Access app.
- 3.2's path rule: create the Access app **before** routing the hostname (static files rely on it). A tunnel helper that
  only routes whole hostnames needs the path rule set by hand in Cloudflare; without it the server still refuses that
  app's tokens on every other path.
- Option for phase 0: skip the stand-in, since the endpoint only answers tokens of its own Access app. Not decided.

Hostnames here are placeholders: `cinema.example.com` is the app, `cinema-mcp.example.com` the proposed MCP hostname,
`<team>.cloudflareaccess.com` the Access team domain. **VERIFY** marks something no document or code settles.

## 1. Summary

- A new plugin, **`mcp`**, off by default, serves one endpoint: `POST /api/mcp` (MCP over Streamable HTTP, stateless, JSON
  answers). It has four tools: `search_titles`, `list_library`, `add_to_library`, `follow_show`.
- **Sign-in:** Cloudflare Access acts as the OAuth server (its *Managed OAuth* setting) on a **separate hostname** that
  reaches only `/api/mcp`. Our server keeps doing what it does today: verify the signed Access assertion on every request.
- **The main risk is sign-in, not the tools.** Managed OAuth fits Claude's documented requirements, but people have reported
  claude.ai failing against it. Phase 0 is therefore a go/no-go test with a stand-in server, before any plugin code.
  Section 3.5 has the fallback; the plugin is the same in both cases.
- **An MCP request knows an email, not a household profile.** The user links their login to one profile in Settings (section 5).
- **Four small core changes are needed** (section 6). The first fixes a data-loss problem that exists today: a browser tab
  that is already open would overwrite whatever Claude just added.

**Decisions for you:** section 11.

## 2. What the code does today

| Fact | Where | Consequence |
|---|---|---|
| Identity comes only from a verified Access JWT (`Cf-Access-Jwt-Assertion` header or `CF_Authorization` cookie), and it must carry an email | `server/auth.js` `verifiedEmail` | Managed OAuth needs no new sign-in code. Service tokens (no email) get 401 |
| Every AUD in `CF_ACCESS_AUD` is accepted on **every** gated route | `server/auth.js`; gates in `http_server.js` (`/api` and the streaming paths) | Adding the MCP app's AUD there would let its tokens open the whole app. Section 6.2 |
| Admin = email in `ADMIN_EMAILS` **and**, with `OWNER_PROFILE_NAME` set, a request made on the unlocked owner profile | `server/profile_routes.js` `adminProfileGate` | An MCP request names no profile, so `req.login.isAdmin` is always false there. Section 6.3 |
| Any login can use any household profile; a PIN is the only lock, proved by a token the browser holds | `server/profile_routes.js` `requireProfile` | The server cannot guess whose library to use, and a PIN must never be typed into a chat. Section 5 |
| A profile's library is two stremio-core blobs, `library` and `library_recent`, in `profile_blobs`. `POST /api/sync/library` **replaced** each blob it was given until 6.1 | `server/profile_routes.js`; writer: `src/common/ssoManager.js` | An open tab erased a server-side addition on its next sync. Fixed, section 6.1 |
| Following a show = a Sentinel monitor. It is admin only and starts checking within a second, so it can start downloads | `POST /api/sentinel/monitor`, `server/sentinel.js` `addMonitored` | `follow_show` is the one tool that uses disk and bandwidth |
| A series in a profile's library already shows its new episodes in **Upcoming** | `server/upnext.js` | A useful answer for people who may not follow: "add it to your library instead" |
| `server/tmdb.js` has title search, IMDb lookup and a kids filter; the `ai` plugin already has tools of this shape | `plugins/ai/server/tools.js` | Reuse `ctx.services.tmdb` and `kidSafe`. Copy the pattern, not the file: plugins never import each other |

## 3. Signing in: a Claude connector through Cloudflare Access

### 3.1 The flow

```
Claude (Anthropic's servers)        Cloudflare Access                        our server
 1 POST /api/mcp, no token   ─────▶ 401 + WWW-Authenticate: resource_metadata
 2 read the metadata, register ───▶ protected-resource + OAuth server metadata, client registration
 3 the user's browser        ─────▶ normal Access login, the policy checks the email
 4 code + PKCE + resource    ─────▶ short-lived access token + refresh token
 5 POST /api/mcp, Bearer …   ─────▶ checks token and policy ────────────────▶ Cf-Access-Jwt-Assertion: <signed JWT>
                                                                               auth.js verifies it → email → linked profile
```

Two consequences:

- Claude's token is opaque and stops at Cloudflare. Our server sees the same signed assertion as for a browser, so the plugin
  contains **no OAuth code and stores no tokens** ([Managed OAuth][cf-oauth]).
- Calls come from Anthropic's servers, not from the user's phone or laptop. The endpoint must be reachable from the internet,
  so home mode (local network) does not apply, and no Access cookie is ever present.

### 3.2 Cloudflare setup (plan A)

| Setting | Value | Why |
|---|---|---|
| Hostname | `cinema-mcp.example.com`, not a path on the main one | See below |
| Tunnel ingress for it | path `^/api/mcp$` → the app; everything else → `http_status:404` | The hostname must not serve the UI, the other APIs or the streaming proxy. Leave it out of `PUBLIC_HOSTS`, which only rewrites playback links |
| Access app | Self-hosted, whole hostname, its own AUD | Discovery documents live at `/.well-known/…` on the same hostname |
| Policy | Allow, named emails only. No Bypass, no "Everyone" | Same people as the app, or fewer |
| Managed OAuth | On | Off by default for self-hosted apps |
| Allowed redirect URIs | `https://claude.ai/api/mcp/auth_callback` | The only callback [Claude's docs][claude-auth] name for the hosted apps. [Oddbit][oddbit] also lists `https://claude.com/api/mcp/auth_callback`: add it only if phase 0 shows Claude using it |
| Localhost / loopback clients | Off, unless Claude Code should connect too | Any program on a computer can claim a loopback address |
| Access token / grant session | 15 minutes / 2 weeks | Cloudflare's recommendation. The policy is checked again at each refresh, so removing an email takes effect within about 15 minutes |

**Why a separate hostname.** An Access app that covers only a path does not serve the discovery documents
([report][starter-pr]). On `cinema.example.com` those `/.well-known/` requests would reach the existing app, whose answer to
Claude is a redirect to a login page. Turning Managed OAuth on for the *existing* app would avoid a new hostname, but then
tokens held by Claude would open the entire app. One label (`cinema-mcp.`), not two (`mcp.cinema.`): the free Universal SSL
certificate covers only first-level subdomains ([limits][cf-ssl]).

### 3.3 What we know about claude.ai and Managed OAuth

| Evidence | Result |
|---|---|
| [Claude's connector requirements][claude-auth] and [Managed OAuth][cf-oauth] | Match on paper: 401 challenge, dynamic registration, PKCE S256, `resource` parameter, refresh |
| [Cloudflare's portal guide][cf-portals] | Documents connecting Claude to an MCP *portal* that uses Managed OAuth |
| [claude-ai-mcp#410][i410] (June 2026) | claude.ai never gets an authorization code, while Claude Code works on the same URL. Seen on a portal **and** on self-hosted apps. One user saw no blocked requests from Anthropic; another got a code by hand as soon as `resource` was in the request. Closed; no fix recorded |
| [claude-ai-mcp#992][i992] (Sept–Oct 2026) | Sign-in and token exchange **succeed**, then the first authenticated `POST` gets an empty `200` and never reaches the origin. Anthropic's reviewer places the cause at the Cloudflare layer. Closed as not planned |
| [Oddbit][oddbit] (Sept 2026) | Same setup as plan A. Sign-in worked but calls vanished until Cloudflare's **Block AI bots** rule was turned off; then it worked. Which client they used is not stated |

These look like **two different failures**:

1. **Before the code (June).** The suspects are a missing `resource` parameter, or Access sending the popup to its ordinary login
   page instead of its OAuth page. Claude's [troubleshooting page][claude-trouble] now says it sends `resource`, so this may be
   fixed. Nobody has confirmed it.
2. **After the token (September).** Sign-in works, then something at the edge answers the call itself. A bot rule fits, and
   Oddbit's fix supports that, but #992 never confirmed it.

I found no report that says plainly "claude.ai works with a self-hosted app and Managed OAuth". **Claude Code working proves
nothing here**: it connects from the user's computer, claude.ai from Anthropic's servers.

### 3.4 Phase 0: the go/no-go test

This creates a public hostname, so it **needs your OK first**. It exposes nothing of Cinema: behind it runs a throwaway
stand-in that knows `initialize`, `server/discover`, `tools/list` and one tool returning a fixed sentence.

1. Create the hostname, tunnel ingress and Access app from 3.2, pointing at the stand-in.
2. Without a token, check:
   - `POST /api/mcp` gives `401`, and `WWW-Authenticate` has `resource_metadata`;
   - that document and `/.well-known/oauth-protected-resource/api/mcp` both load, and `resource` is exactly
     `https://cinema-mcp.example.com/api/mcp` (no trailing slash);
   - the first `authorization_servers` entry is the team domain, and its metadata has a matching `issuer`;
   - note the order of `authentication_methods`: `cloudflared` before `oauth` was one suspect in #410.
3. Add the connector in claude.ai. In the sign-in address, check that the path is `/cdn-cgi/access/oauth/authorization` (not
   `/cdn-cgi/access/login/…`) and that `resource` is the exact connector URL, and note the `redirect_uri`. Sign in and call the
   tool. Repeat from the phone app.
4. On the stand-in, record without storing the token: does the `POST` arrive; does the assertion carry `email` and the new
   app's AUD; which protocol version Claude asks for; whether it sends an `Origin` header.
5. If sign-in works but nothing arrives, look at Security Events for the hostname. Try a Skip rule for this hostname only
   before touching the zone-wide setting: *Block AI bots*, or on newer dashboards the *Agent* category of the AI bot policies.
   Which rules a Skip can cover depends on the Cloudflare plan: **VERIFY**.
6. Wait past the token lifetime (15 minutes) and call again, to see a refresh.

**Go:** steps 3, 4 and 6 pass. **No-go:** use plan B. Either way, remove the stand-in and write the results into this file.

### 3.5 Plan B: a small OAuth front at the edge

If claude.ai cannot use Managed OAuth, put a Cloudflare Worker in front. Towards Claude it is an ordinary OAuth server, built on
Cloudflare's [`workers-oauth-provider`][workers-oauth]. Towards Access it is an *Access for SaaS* (OIDC) app, the pattern in
Cloudflare's [Secure MCP servers][cf-secure]. It forwards each call to `cinema-mcp.example.com` with the user's Access token,
which that app accepts through a [Linked App Token][cf-linked] policy.

- **Unchanged:** the plugin and the core changes. Access documents that it passes the user's identity on, so our server should
  still get a signed assertion with the email (**VERIFY**: email and AUD for a linked token).
- **Cost:** a second thing to deploy and update, a sign-in page that is public by nature, and OAuth grants kept in Workers KV.

### 3.6 Not proposed

- **An OAuth server inside Cinema.** Others have made this work with claude.ai ([example][ha-mcp]), but it needs Access
  *bypassed* on the MCP and token paths. A bug in our code would then be reachable by anyone.
- **Service tokens or a fixed header.** No email, so `auth.js` refuses them, and Claude's custom headers are a limited beta.
- **No sign-in with a secret URL.** Fails open if the URL leaks. Auth here fails closed.
- **An MCP portal.** One more hop with the same Managed OAuth step, and no advantage for a single server.

### 3.7 What the user does

1. In Cinema: **Settings › Claude**, open on the profile Claude should use, then **Link this profile** (section 5).
2. In Claude: **Customize › Connectors › Add custom connector**, URL `https://cinema-mcp.example.com/api/mcp`, then sign in. On
   Team and Enterprise plans an owner adds it first.
3. In the connector's tool permissions, keep `add_to_library` and `follow_show` on "ask first".

## 4. The plugin

```
plugins/mcp/
  plugin.json          defaultEnabled false; env: TMDB_API_KEY (required), MCP_ALLOWED_ORIGINS (optional)
  AGENTS.md            what is special here (section 7 in short)
  README.md            Cloudflare and Claude setup steps, placeholders only
  server/index.js      register(ctx): migration, routes
  server/protocol.js   JSON-RPC and MCP, no knowledge of Cinema
  server/tools.js      the four tools: schemas and handlers
  server/links.js      login → profile links
  ui/index.js, ui/Settings.js   settingsSections slot: "Claude"
  test/mcp.nt.js, test/tools.nt.js, test/links.nt.js, test/settings.spec.js
```

Start with `pnpm plugin:new mcp "Claude connector" --ui`.

### 4.1 Protocol

Written by hand, without the MCP SDK: the server image installs only `express` and `jose`, and a stateless, tools-only server
needs six methods. It must speak **two generations**, because the current revision dropped the handshake that older clients
start with, and Claude's docs still refer to the 2025 revisions.

| | Current ([2026-07-28][mcp-http]) | Older (2025-06-18, 2025-11-25) |
|---|---|---|
| Recognised by | `_meta["io.modelcontextprotocol/protocolVersion"]` in the request | its absence |
| Start | `server/discover` (optional for the client, required for us) | `initialize`, then `notifications/initialized` → `202` |
| Methods | `tools/list`, `tools/call` | the same, plus `ping` |
| Headers | `MCP-Protocol-Version`, `Mcp-Method`, and `Mcp-Name` for `tools/call` must match the body, else `400` / `-32020` | `MCP-Protocol-Version` if sent |
| Unknown version | `400` / `-32022`, listing ours | answer `initialize` with 2025-11-25 |
| Unknown method | `404` / `-32601` | `200` / `-32601` |
| Results | `resultType: "complete"`; list and discover also `ttlMs`, `cacheScope: "private"` | plain |

Both generations:

- `GET` and `DELETE` → `405`. No event stream, no session ID (an incoming one is ignored).
- An `Origin` header that is present and not in `MCP_ALLOWED_ORIGINS` → `403`. None is fine: Claude calls server to server.
  This, plus accepting only `application/json`, stops a web page from using a browser's Access cookie.
- Batches and bodies over 64 KB are refused.
- Tools are listed in a fixed order, and the list is the same for everyone. A refusal happens in the call, where it can say why.
- A protocol mistake is a JSON-RPC error. A tool that cannot do the job returns `isError: true`, a code and one plain sentence.

### 4.2 Tools

| Tool | Input | Does | Annotations |
|---|---|---|---|
| `search_titles` | `query` (2–100 characters), `type?` | `tmdb.search`, at most 8 results: IMDb id, title, year, type, rating, short overview, `in_library`, `on_server` | read-only, open world |
| `list_library` | `source`: `profile` (default) or `server`; `query?`, `type?`, `limit?` (25, max 100), `offset?` | `profile`: titles saved in the linked profile, newest first, with `on_server`. `server`: titles on disk, with episode counts | read-only |
| `add_to_library` | `imdb_id`, `type` | Saves the title to the linked profile. Answers `added` or `already_saved` | write, not destructive, idempotent |
| `follow_show` | `imdb_id` | Sentinel monitor for **new episodes only**. Answers `following` or `already_following` with the current scope | write, not destructive, idempotent, open world |

Shared rules:

- **"Saved" means one thing everywhere:** the newest copy of the title across both blobs has `removed: false` and `temp: false`.
  `library_recent` also holds everything merely watched (`temp: true`), so without this rule `list_library` would leak watch
  history. `in_library` and `already_saved` use the same rule.
- **Ids in, facts looked up here.** The write tools take an IMDb id. Name and poster come from TMDB on our side, so invented
  text never enters the database. An unknown id, or a film passed to `follow_show`, is refused.
- **Never returned:** emails, profile names, file names or paths, release names, stream links, watch history, the Locked folder
  (it is not in the server library anyway). Since 2026-12-23 watch history, continue watching and upcoming
  episodes are returned when the link's own switch is on.
- **Limits per login:** 60 calls per 10 minutes, 30 additions and 5 new follows a day.
- **Audit:** `mcp.link`, `mcp.unlink`, `mcp.library.add`, `mcp.follow`, through `ctx.db.audit`.
- **Kids profiles:** search and add go through the kids filter; `source: "server"`, `on_server` and `follow_show` are not
  available. This matches the `ai` plugin.

`add_to_library`:

1. `tmdb.byImdb`, then `tmdb.details`. `byImdb` can return the other kind when the asked one is missing, so check the type.
2. Already saved: answer `already_saved` and write nothing.
3. Otherwise write it to `library_recent` with `removed: false`, `temp: false` and `_mtime` now, **keeping an existing `state`**
   so watch progress survives.
4. A new item needs every field the core requires: `_id`, `name`, `type`, `removed`, `temp`, `_mtime`, and a `state` with
   `timeWatched`, `timeOffset`, `overallTimeWatched`, `timesWatched`, `flaggedWatched`, `duration`, all `0`. One malformed item
   can stop the app from starting. The list comes from stremio-core's development branch: **VERIFY** against the pinned
   `@stremio/stremio-core-web` 0.65.1 by loading a profile that has an added item.

The title shows up the next time the app loads, not in a tab that is already open. The tool's answer says so.

`follow_show`:

1. Look for an existing monitor first. If there is one, change nothing: passing `new` to `addMonitored` would narrow a show that
   is set to "all".
2. Call `ctx.services.sentinel.addMonitored({ imdbId, title, poster, scope: { mode: 'new' } })` as a method, at call time. Core
   wraps it for live updates *after* plugins load, so a reference taken in `register` would miss that.
3. Do not pass the household profile as `profileId`: there it means the **quality** profile.

## 5. Linking a login to a profile

**Settings › Claude**, shown for the profile in use:

- **Link this profile** creates the link: this login (email) → this profile. The route uses `requireProfile`, so a PIN profile
  must be unlocked at that moment. One link per login; linking another profile replaces it.
- **Let Claude add titles**: on by default.
- **Let Claude follow shows (starts downloads)**: off by default, and offered only while `req.login.isAdmin` is true, which with
  `OWNER_PROFILE_NAME` set means on the unlocked owner profile.
- **Unlink**, and when Claude last used it.

Table `mcp_links(email PRIMARY KEY, profile_id, can_add, can_follow, pin_mark, created_at, last_used_at)`, through
`ctx.db.migrate`. `pin_mark` is a hash of the profile's stored PIN hash: when the PIN is set, changed or removed, it no longer
matches and the link stops working until someone who can unlock the profile links again. A deleted profile ends the link too.

Routes: `GET`, `PUT` and `DELETE /api/mcp/link`, on the normal hostname only. Every tool call without a valid link answers
`not_linked`, with a pointer to Settings.

## 6. Core changes

Each is small and testable alone. The only upstream file touched is `http_server.js`; update its row in
`docs/upstream-touchpoints.md`.

**6.1 Library sync merges instead of overwriting. Done and live.** `mergeLibrary` in `server/profile_library.js` is
used by `POST /api/sync/library` and by the browser at start (`src/common/ssoManager.js`), so both apply the same rules:

- Every copy, stored and incoming, from both blobs goes into one map by title id. The newer `_mtime` wins; on a tie the
  incoming copy wins. A copy without a valid `_mtime` counts as the oldest.
- **The winning copy also decides the blob.** The core keeps the 200 newest titles in `library_recent` and moves the rest to
  `library` *without* touching `_mtime`. Merging each blob on its own would leave the moved title in both.
- When one side holds two copies with the same time, the one in `library` wins: `POST /api/offline/progress` stamps both
  alike, and the copy it creates in `library_recent` is only watched (`temp`), not saved.

Removing a title still works: the core marks it `removed: true` with a new `_mtime` and does not delete it (checked in the
running app with 0.65.1). This also protects two devices used at once.

The browser used to compare `mtime`, but items carry `_mtime`, so its local copy always won.

`savedItems(raw, profileId)` (in `server/sdk.js`) lists what a profile has saved, from both blobs. For You, the AI brief and
the poster menu (`getLibraryState.js`) used to look for saved titles only in `library`, which is empty for a library of 200
titles or fewer; they now read both. `list_library` should use `savedItems` too.

Still to do for `add_to_library`: an `upsertItem` that follows the same rules.

**6.2 An AUD that opens one path.** New setting `CF_ACCESS_AUD_PATHS=<aud>=/api/mcp`. In `server/auth.js`:

- a token with that AUD is valid **only** when the request path is exactly `/api/mcp`; anywhere else it is a 401;
- `req.login.boundTo` is `/api/mcp` for such a request and `null` otherwise. The plugin refuses anything without it, so an
  ordinary browser session cannot call the tools;
- compare the raw path of `req.originalUrl`. Express ignores case and a trailing slash, so `/API/MCP/` reaches the handler, but
  both checks then refuse it.

The tunnel's path rule already blocks everything else. This is the second lock, in the part we can test.

**6.3 `ctx.auth.adminFor(email, profileId)`.** True when the email is an admin's and, with `OWNER_PROFILE_NAME` set, the profile is
the owner profile. `follow_show` needs it **and** `can_follow`, on every call, so removing someone from `ADMIN_EMAILS` takes
effect at once. Add it to `server/plugins/testing.js` and `docs/plugins.md` in the same change.

**6.4 Wiring** in `http_server.js`: pass `adminFor` to the plugin context.

## 7. Security and privacy

- **Three independent checks before a tool runs:** Access policy and OAuth at Cloudflare, the signature and path-bound AUD in
  `auth.js`, and the profile link with its permissions in the plugin. Missing configuration at any of them means a refusal.
- **Text that steers Claude.** A web page or document in the same conversation could tell Claude to follow shows. Limits: Claude
  asks before write tools, following is off until switched on, "new episodes only" cannot fetch a back catalogue, 5 a day,
  every write is in the audit log, and nothing here can delete, download a given release or change settings.
- **Data leaves the house.** What the tools return, including titles saved in the profile, becomes part of a Claude
  conversation at Anthropic. That is the point of the feature, but `docs/third-party-services.md` now says nothing about the
  library leaves the server. It needs an exception, and the Settings section should say so before linking.
- **Turning it off:** Unlink in Settings, switch the plugin off, remove the email from the Access policy, or delete the Access
  app. The last two need nothing from our server.
- **Logs:** method, tool name, result and duration. No arguments, tokens or assertions.

## 8. Tests

House rules: every backend change has a `*.nt.js` test, and everything stays green. Plugin tests use `fakeCtx` with an in-memory
database and stub `tmdb`, `library` and `sentinel`. Nothing calls TMDB, Cloudflare or Claude.

| File | Covers |
|---|---|
| `plugins/mcp/test/mcp.nt.js` | Both generations end to end over a real Express app; header mismatch, unknown version, method and tool; notification → 202; GET/DELETE → 405; foreign `Origin` → 403, none → OK; batch and oversized body refused; login without `boundTo` refused; same tool list every time |
| `plugins/mcp/test/tools.nt.js` | Results contain only allowed fields (stubs include a path, a release name and an email, and none may appear); a title that was only watched is never listed or marked `in_library`. Add: new, already saved, re-add after removal, `state` kept, all required fields present, wrong type. Follow: needs admin **and** the switch; an existing "all" scope is untouched; a `sentinel.addMonitored` replaced after `register` is the one called. Kids rules. Daily limits. Audit rows |
| `plugins/mcp/test/links.nt.js` | Link, replace, unlink; a locked profile cannot be linked; a changed PIN or deleted profile ends the link; `can_follow` refused to a non-admin |
| `plugins/mcp/test/settings.spec.js` | The `settingsSections` item exists; the follow switch is hidden for non-admins |
| `server/test/profile_library.nt.js` (done) | Newer wins in both directions, ties, missing `_mtime`, corrupt blob, removal kept; the 201st title moving from `library_recent` to `library` with the same `_mtime` ends up in one blob only |
| `server/test/profiles.nt.js` | A tab that posts an old copy no longer erases a title added on the server. The current sync test passes unchanged |
| `server/test/auth.nt.js` | Path-bound AUD: accepted on `/api/mcp`; 401 on `/api/me`, `/api/mcp/link`, `/API/MCP/` and a streaming path. The main AUD still works elsewhere, with `boundTo: null` |
| `server/test/admin_profile_gate.nt.js` | `adminFor`: with and without `OWNER_PROFILE_NAME`, wrong profile, non-admin email |
| `tests/librarySync.spec.js` (done) | The browser merge uses `_mtime` |

Already in the repo and must stay green: `boot.nt.js` (all plugins on, and none), `boundaries.nt.js`, `content_guard.nt.js`.

```bash
NODE_PATH=.cache/server-deps/node_modules node --test plugins/mcp/test/*.nt.js   # after one pnpm test:server
pnpm test:server
pnpm test
pnpm lint
pnpm check:upstream
```

**By hand, on `localhost` only:** the dev run from `AGENTS.md` with a scratch `CINEMA_DATA_DIR`, `CINEMA_PLUGINS=all` and
`CF_ACCESS_AUD_PATHS=dev=/api/mcp`. In development, `DEV_EMAIL` counts as bound on a listed path. Point MCP Inspector at
`http://localhost:3099/api/mcp`, add a title with a tab open, let the tab sync, reload, and check that the title is there and the
app starts. The public hostname is used only for the connector itself, in phases 0 and 4.

## 9. Phases

| # | What | Done when | Needs your OK |
|---|---|---|---|
| 0 | Sign-in test with a stand-in server (3.4) | Go or no-go, written here | **Yes**: public hostname, Access app, maybe a bot rule |
| 1 | Core: merging sync and the browser fix (6.1). **Code done** | Tests green. Worth shipping even without MCP | Deploy (about 10 s outage) |
| 2 | Core: path-bound AUD, `adminFor`, wiring (6.2–6.4) | Tests green; no change with the new setting unset | |
| 3 | Plugin with search, list and add, plus Settings | Works in MCP Inspector on `localhost` | |
| 4 | Point the hostname at `/api/mcp`, connect claude.ai | Search, list and add work from web and phone | **Yes**: this is when Cinema's endpoint becomes reachable |
| 5 | `follow_show` | Refused without the switch; one real show followed | Deploy |

If phase 0 is a no-go, plan B's Worker goes between 3 and 4. Phase 1 does not depend on phase 0 and can go first.

Later, if wanted: show an added title in open tabs at once (`ctx.events.emitScoped` and an `appOverlays` component), more scopes
for `follow_show`, a "remove from library" tool, several linked profiles.

## 10. Documentation to update when building

`AGENTS.md` (plugin list, `CF_ACCESS_AUD_PATHS`), `docs/plugins.md` (plugin table, `ctx.auth.adminFor`, SDK list),
`docs/third-party-services.md` (Anthropic row and the summary line), `docs/upstream-touchpoints.md`, `.env.example`. The real
hostname and AUD go in `.env` and `data/`, never in git.

## 11. Decisions for you

1. **May phase 0 create a public test hostname and Access app?** Nothing else can answer whether claude.ai can sign in.
2. **What should "follow" mean?** Proposed: Sentinel, new episodes only, admin only, so it downloads. The lighter option is to
   leave `follow_show` out: adding a show to the library already lists its new episodes in Upcoming.
3. **If Block AI bots turns out to be the obstacle and only a zone-wide switch fixes it,** is that acceptable for the other
   sites on the domain? If not, use another domain for this hostname.
4. **Is it fine that saved titles reach Anthropic** when someone asks about their library? If not, drop `list_library` and the
   `in_library` flag.

## 12. Sources

Read on 2026-12-22. Issues and the Oddbit article are other people's reports, not vendor documentation.

- Cloudflare: [Managed OAuth][cf-oauth], [application paths][cf-paths], [Secure MCP servers][cf-secure],
  [Linked App Token][cf-linked], [MCP portals][cf-portals], [Universal SSL limits][cf-ssl]
- Claude: [connector authentication][claude-auth], [troubleshooting][claude-trouble], [Anthropic IP addresses][claude-ips]
- MCP 2026-07-28: [Streamable HTTP][mcp-http], [versioning][mcp-versioning], [tools][mcp-tools], [discover][mcp-discover]
- Reports: [claude-ai-mcp#410][i410], [claude-ai-mcp#992][i992], [cloudflare-starter#7][starter-pr], [Oddbit][oddbit],
  [ha-mcp discussion][ha-mcp]

[cf-oauth]: https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/
[cf-paths]: https://developers.cloudflare.com/cloudflare-one/access-controls/policies/app-paths/
[cf-secure]: https://developers.cloudflare.com/cloudflare-one/access-controls/ai-controls/secure-mcp-servers/
[cf-linked]: https://developers.cloudflare.com/cloudflare-one/access-controls/applications/linked-app-token/
[cf-portals]: https://developers.cloudflare.com/cloudflare-one/access-controls/ai-controls/mcp-portals/
[cf-ssl]: https://developers.cloudflare.com/ssl/edge-certificates/universal-ssl/limitations/
[workers-oauth]: https://github.com/cloudflare/workers-oauth-provider
[claude-auth]: https://claude.com/docs/connectors/building/authentication.md
[claude-trouble]: https://claude.com/docs/connectors/building/troubleshooting.md
[claude-ips]: https://platform.claude.com/docs/en/api/ip-addresses
[mcp-http]: https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http
[mcp-versioning]: https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning
[mcp-tools]: https://modelcontextprotocol.io/specification/2026-07-28/server/tools
[mcp-discover]: https://modelcontextprotocol.io/specification/2026-07-28/server/discover
[i410]: https://github.com/anthropics/claude-ai-mcp/issues/410
[i992]: https://github.com/anthropics/claude-ai-mcp/issues/992
[starter-pr]: https://github.com/mckalexee/cloudflare-starter/pull/7
[oddbit]: https://oddbit.id/en/articles/cloudflare-block-ai-bots-mcp-server
[ha-mcp]: https://github.com/homeassistant-ai/ha-mcp/discussions/1674
