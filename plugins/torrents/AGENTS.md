# Plugin `torrents`

Multi-indexer search, season packs, and swarm-ranked Popular / Trending charts backed by a self-hosted Prowlarr instance.

## Rules
- **No indexer URLs, scraper names, or release-group names in git** (`server/test/content_guard.nt.js`). Indexers are configured inside Prowlarr itself; this plugin only talks to `PROWLARR_URL` with `PROWLARR_API_KEY`.
- **Boundary rules** (`server/test/boundaries.nt.js`): server code imports only Node builtins, sibling files in `server/`, or `../../../server/sdk.js`. Live services come through `ctx`.
- **Kid safety**: `requireProfile` + kids check blocks all `/api/torrents/*` search/browse/grab routes for kid profiles.
- **No automatic organization here**: this plugin queues torrents into the configured staging folder (default `/downloads/cinema`) with rich metadata (`imdbId`, `tmdbId`, `type`, `showTitle`, `season`, `isPack`, `sourceIndexer`). Organization/cleanup/renaming is handled separately by the library organizer.

## API routes
- `GET /api/torrents/status` — Prowlarr connectivity, indexer summary, active staging/library folders (admin sees full indexer details).
- `GET /api/torrents/trending?category=movies|foreign|tv` — cached swarm-ranked titles grouped and enriched with TMDB + IMDb ratings.
- `POST /api/torrents/trending/refresh` — admin-only manual refresh.
- `GET /api/torrents/search?q=...&kind=all|movie|episode|pack&category=all|movies|tv|foreign&resolution=...&sort=seeders|size|newest|score&limit=...` — live multi-indexer search via Prowlarr.
- `GET /api/torrents/title?type=movie|series&title=...&year=...&imdbId=...&season=...` — releases and season packs for a specific movie/show.
- `POST /api/torrents/grab` — queue a selected release (or best match for a quality profile) into Transmission using the configured staging folder and full metadata.
- `GET /api/torrents/settings`, `PUT /api/torrents/settings` — admin-only settings (`stagingDir`, `moviesDir`, `tvDir`, `refreshMinutes`, `minSeeders`).

## UI slots
- `routes`: `#/torrents` (`TorrentsRoute`)
- `sidebarTabs`: `Torrents` (after `discover`)
- `discoverActions`: `Torrents & Packs` link
- `metaDetailsSections`: collapsible `Releases & Packs` section on title pages
- `adminTabs`: `Torrents` tab (indexer health, folder configuration, manual refresh)

## Tests
- `plugins/torrents/test/parser.nt.js`
- `plugins/torrents/test/grouping.nt.js`
- `plugins/torrents/test/routes.nt.js`
- `plugins/torrents/test/torrents.spec.js`
