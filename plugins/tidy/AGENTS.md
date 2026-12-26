# Plugin `tidy`

Admin > Tidy up: renames and organizes videos **already in the library**. It finds and downloads nothing, and never runs by itself.
Read `docs/plugins.md` for the contract; this file is only what is special about this plugin.

- `server/plan.js`: reads disk and library, changes nothing. One unit = a folder or loose video directly inside a library root;
  a unit is moved whole or skipped whole with a reason code (texts in `ui/tidyText.js`).
- `server/index.js`: routes (admin only) `GET /api/tidy/plan`, `POST /api/tidy/apply { units }`, `GET /api/tidy/runs`,
  `POST /api/tidy/runs/:id/undo`. A unit's id is a hash of its moves, so apply runs only what was previewed.
- All file moves go through core `Library.moveFiles()`: all or nothing per unit, never overwrites, keeps `media_files` ids and
  matches, then fires hook `library.moved` (download records and plugin `offline` follow it).
- Layout: `Title (Year)/Title (Year) (tags).ext`, `Show (Year)/Season 03/Show (Year) - S03E01 - Name (tags).ext`,
  `Season 03/Extras/...`, `Subs/`. New names must parse back to the same season and episode (`server/library/parse.js`).
- Never touched: `/downloads`, cold (cloud) roots, anything Transmission still lists, unidentified titles.
- Junk goes to `<root>/.cinema-trash/<time>-<run>/` (the scan ignores dot folders) and is deleted after 30 days.
- Own table: `tidy_runs`. Tests: `test/tidy.nt.js`, `test/tidyText.spec.js`.
