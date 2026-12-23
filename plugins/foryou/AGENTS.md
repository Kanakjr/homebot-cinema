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
  - `engine.js`: pure per-profile taste model, candidate scoring, explainability (`reasons`), diversity re-ranking, and 20–30 dynamic row builders.
  - `routes.js`: `GET /api/foryou/rows`, `POST /api/foryou/refresh`, `GET/POST /api/foryou/feedback`, `GET /api/foryou/taste` (all behind `ctx.auth.requireProfile`).
- **UI** (`ui/`):
  - Slot `boardRows` (`BoardRows.js`): single **Top Picks for \<Profile\>** row on Home (`Board.js`), with *"All For You →"* link to `#/foryou`.
  - Slot `sidebarTabs` + `routes` (`/foryou`): **For You** tab in the left sidebar directly below Discover, opening the full Netflix-style 20–30 row browse page with taste summary, filters, 👍/👎 feedback, *"Why?"* explanations, and feedback manager.
  - Slot `metaDetailsSections` (`TitleFeedback.js`): compact match & 👍/👎 bar on movie/series detail pages.
- **Tests**: `test/*.nt.js` (server/engine/routes with `fakeCtx` + in-memory SQLite) and `test/*.spec.js` (UI slot contract).
