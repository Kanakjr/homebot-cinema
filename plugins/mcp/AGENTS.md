# Plugin `mcp`

The server as tools for AI assistants (Claude, Gemini, ...): MCP over Streamable HTTP at `POST /api/mcp`. Off by default.
Read docs/plugins.md for the contract; setup steps are in `README.md` here, the reasoning in `docs/mcp-plan.md`.

- **Sign-in is not ours.** Cloudflare Access (Managed OAuth) signs the person in; core accepts that app's tokens on
  `/api/mcp` only (`CF_ACCESS_AUD_PATHS`), and the plugin refuses every login without `req.login.boundTo`. No tokens,
  keys or OAuth code here. Never add the AUD to `CF_ACCESS_AUD`.
- **A login is linked to one profile** (Settings, AI assistants; `server/links.js`). A PIN change or a deleted profile
  ends the link. Saving is on by default; downloading and following are off until switched on.
- **Rules that must hold** (`test/mcp.nt.js`): nothing returned carries an email, profile name, path, release name,
  stream link or watch history; "in the library" means saved, not watched; kids profiles get filtered titles and no
  server list, downloads or following; downloads and follows have daily limits and are audited; nothing deletes.
- `follow_show` calls `ctx.services.sentinel.addMonitored` on the object at call time (core wraps it after plugins load).
- `server/protocol.js` knows nothing about Cinema and speaks both MCP generations (2026-07-28 and 2025 `initialize`).
- Tools are listed in a fixed order, the same for everyone; refusals happen in the call, with a reason.
