# Plugin `foryou`: Local Netflix-style recommendations

Contract: `docs/plugins.md`. Only what is special here.

- **100% local intelligence**: No external recommendation API is ever called. Taste vectors, graph scoring, MMR diversity, kids safety (`sdk.kidSafe`), and row generation run locally in Node.js + SQLite (`foryou_*` tables) using watch history (`sdk.profileHistory`), saved library (`sdk.savedItems`), explicit 👍/👎 feedback, server inventory (`ctx.services.library`), and TMDB metadata cached in SQLite (`ctx.services.tmdb.titleProfile` + `discover`).
- **Watched means played**: history is read with `playedOnly` (saving a title stamps `lastWatched`) and topped up from the
  `nowplaying` play log (`sdk.profilePlays`, optional). `finished` is about the last episode, `everFinished` about the show.
  Saved titles shape taste and may be recommended; they never seed a "Because you watched" row.
- **Inactive** without `TMDB_API_KEY` (shared with `find`, `similar`, `collections`).
- **Server** (`server/`):
  - `store.js`: SQLite schema (`foryou_titles`, `foryou_feedback`, `foryou_prefs`, `foryou_cache`) and profile bucket readers.
  - `indexer.js`: incremental local TMDB metadata + candidate pool caching with concurrency caps and in-flight coalescing.
  - `engine.js`: pure per-profile taste model, candidate scoring, explainability (`reasons`), diversity re-ranking. Its 20–30 dynamic rows are only for profiles **without** a base taste profile.
  - `base.js`: the **base taste profile** schema (`normalizeBase`) and the lane catalog (`LANES`: gate, match rules, TMDB candidate queries).
  - `curated.js`: rows for a profile with a base. Fixed order and ids (`top-picks`, `watchlist`, `lane:<id>`, `people`); Top Picks takes lanes in proportion to their weight with 1 in N trending. Behaviour is damped by evidence and capped (`MAX_LANE_SHIFT`, `MAX_BEHAVIOUR`): a like or two must not move the page (`test/base.nt.js`). Bump `ENGINE_VERSION` in `routes.js` when ranking changes.
  - The Hindi lane is three chart rows, shown right under Top Picks, not recommendations (`HOT` in `base.js`): `lane:hindi-series` and `lane:hindi-movies` (daily TMDB popularity on the Indian subscriptions, daily soaps over 200 episodes left out), and `lane:hindi-horror` for profiles that also pick horror (Hindi plus other Indian languages, marked `horror` in `primed.hot`). No vote bars, and favourites and wants stay in them; Top Picks takes only unknown titles from the two trending rows. Bump `HOT.version` when what is fetched changes.
  - `indexer.primeProfile`: background indexing of a base's favourites, lane queries, people and weekly trending; `/rows` answers `building: true` meanwhile.
  - `routes.js`: `GET /api/foryou/rows`, `POST /api/foryou/refresh`, `GET/POST /api/foryou/feedback`, `GET /api/foryou/taste`, `GET/PUT/DELETE /api/foryou/base` (adult profiles only), `GET /api/foryou/search` (all behind `ctx.auth.requireProfile`).
- **UI** (`ui/`):
  - Slot `boardRows` (`BoardRows.js`): single **Top Picks for \<Profile\>** row on Home (`Board.js`), with *"All For You →"* link to `#/foryou`.
  - `TasteProfile.js`: the taste questions (from the For You header). Likes and dismissals update cards in place (`state.follow`) without refetching.
  - Slot `sidebarTabs` + `routes` (`/foryou`): **For You** tab in the left sidebar directly below Discover, opening the browse page with taste summary, filters, 👍/👎 feedback, *"Why?"* explanations, and feedback manager.
  - Slot `metaDetailsSections` (`TitleFeedback.js`): compact match & 👍/👎 bar on movie/series detail pages.
- **Seeding a profile** without the UI: `data/plugin-data/foryou/base-profile-<profileId>.json` (the `normalizeBase` shape) is imported once if that profile has none. Personal, never in git.
- **Tests**: `test/*.nt.js` (server/engine/routes with `fakeCtx` + in-memory SQLite) and `test/*.spec.js` (UI slot contract).
