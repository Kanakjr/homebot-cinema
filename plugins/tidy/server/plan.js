'use strict';
// What tidying would do, one "unit" at a time: a folder (or loose video) directly inside a library root. Reads the disk and the
// library, changes nothing. A unit is moved whole or skipped whole, with the reason.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { parseName, parseMediaPath, normTitle, isVideoFile } = require('../../../server/sdk');

const TRASH = '.cinema-trash';
const RECENT_MS = 10 * 60 * 1000;
const MAX_SAMPLE_BYTES = 200 * 1024 * 1024;
const SUB_RE = /\.(srt|ass|ssa|sub|idx|vtt|sup)$/i;
const TWIN_RE = /\.(mkv|avi)$/i;
const PARTIAL_RE = /\.(part|partial|tmp|temp|crdownload|!qb|!ut|aria2)$/i;
const EXTRAS_RE = /^(featurettes?|extras?|bonus|deleted[ ._-]scenes|behind[ ._-]the[ ._-]scenes|interviews?|trailers?|shorts)$/i;
const SUBS_DIR_RE = /^(subs?|subtitles?)$/i;
const SAMPLE_RE = /(^|[\s._/-])sample([\s._-]|$)/i; // same rule as the library scan
const JUNK_RE = /\.(txt|nfo|url|website|webloc|html?|lnk|sfv|md5|torrent|nzb|diz)$/i;
const SYSTEM_RE = /^(\.DS_Store|\._.*|Thumbs\.db|desktop\.ini)$/i;
const IMAGE_RE = /\.(jpe?g|png|gif|webp|bmp)$/i;
const ARTWORK_RE = /^(.*[-_. ])?(poster|fanart|folder|cover|backdrop|banner|logo|clearart|landscape|thumb|season\d*)\d*\.[a-z]+$/i;

const nfc = (s) => String(s).normalize('NFC');
const stemOf = (name) => name.replace(/\.[^.]+$/, '');
const pad = (n) => String(n).padStart(2, '0');
const fullKey = (p) => nfc(p).toLowerCase(); // macOS volumes ignore case

/** A title as part of a file name. */
function safeName(s) {
    return nfc(s).replace(/\s*:\s+/g, ' - ').replace(/[:/\\|]/g, '-').replace(/[?*"<>\u0000-\u001f]/g, '') // eslint-disable-line no-control-regex
        .replace(/\s+/g, ' ').trim().slice(0, 110).replace(/^[. ]+|[. ]+$/g, '');
}

/** The facts worth keeping from a release name: "(2160p DV HDR10 BluRay HEVC)". */
function qualityTag(name, res, codec) {
    const has = (re) => re.test(name);
    const out = [res];
    if (has(/\b(dv|dovi|dolby[ ._-]?vision)\b/i)) out.push('DV');
    if (has(/\bhdr10(\+|plus)/i)) out.push('HDR10+');
    else if (has(/\bhdr10\b/i)) out.push('HDR10');
    else if (has(/\bhdr\b/i)) out.push('HDR');
    if (has(/\bremux\b/i)) out.push('Remux');
    if (has(/\bblu[ ._-]?ray\b/i)) out.push('BluRay');
    else if (has(/\bweb[ ._-]?dl\b/i)) out.push('WEB-DL');
    else if (has(/\bweb[ ._-]?rip\b/i)) out.push('WEBRip');
    out.push(codec === 'hevc' || codec === 'av1' || codec === 'avc' ? codec.toUpperCase() : codec);
    const list = out.filter(Boolean);
    return list.length ? ` (${list.join(' ')})` : '';
}

/** Files of a folder, with what cannot be judged: links and folders that do not open. */
function listFiles(dir) {
    const files = [];
    let odd = false;
    const walk = (rel) => {
        let entries;
        try { entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true }); } catch (_) { odd = true; return; }
        for (const e of entries) {
            const r = rel ? `${rel}/${e.name}` : e.name;
            if (e.isDirectory()) walk(r);
            else if (e.isFile()) files.push(r);
            else odd = true;
        }
    };
    walk('');
    return { files, odd };
}

const skip = (code) => Object.assign(new Error(code), { skip: code });

/**
 * deps: library, torrents (Transmission's list with files), converting (Set of paths being remuxed),
 * episodeNames(imdbId) -> Promise<Map "s:e" -> name> (throws when they cannot be had), now.
 * -> { units: [{ id, name, root, titles, moves: [{ from, to, kind }], left: [path] }], skipped: [{ name, root, reason }] }
 */
async function buildPlan({ library, torrents, converting = new Set(), episodeNames, now = Date.now() }) {
    const raw = library.raw;
    const rows = new Map(raw.prepare(`SELECT f.path, f.season, f.episode, f.resolution, f.video_codec codec, i.id itemId, i.type, i.title, i.year, i.norm, i.matched, i.imdb_id imdbId
        FROM media_files f JOIN media_items i ON i.id = f.media_item_id`).all().map((r) => [r.path, r]));
    const held = torrents.flatMap((t) => (t.files && t.files.length ? t.files.map((f) => f.name) : [t.name]).map((n) => fullKey(path.join(t.downloadDir, n))));
    const roots = library.rootList();
    const units = [];
    const skipped = [];

    for (const root of roots.filter((r) => r.kind !== 'cold' && library.rootOnline(r))) {
        const entries = fs.readdirSync(root.path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
        for (const e of entries) {
            if (e.name.startsWith('.')) continue;
            const unitPath = path.join(root.path, e.name);
            if (roots.some((r) => r.path !== root.path && (r.path === unitPath || r.path.startsWith(unitPath + path.sep)))) continue;
            let rels;
            let odd = false;
            if (e.isDirectory()) {
                const l = listFiles(unitPath);
                rels = l.files.map((f) => `${e.name}/${f}`);
                odd = l.odd;
            } else {
                if (!e.isFile() || !rows.has(unitPath)) continue; // loose files that are not library videos are never touched
                const stem = stemOf(e.name);
                rels = entries.filter((x) => x.isFile() && (x.name === e.name || (SUB_RE.test(x.name) && x.name.startsWith(`${stem}.`)) || (TWIN_RE.test(e.name) && x.name === `${stem}.mp4`))).map((x) => x.name);
            }
            const known = rels.filter((r) => rows.has(path.join(root.path, r)));
            if (!known.length) continue;
            try {
                if (odd) throw skip('unreadable');
                const own = fullKey(unitPath);
                const mine = new Set(rels.map((r) => fullKey(path.join(root.path, r))));
                if (held.some((h) => h === own || mine.has(h) || h.startsWith(own + path.sep))) throw skip('in_transmission');
                if (known.some((r) => !(rows.get(path.join(root.path, r)).matched > 0))) throw skip('not_identified');
                for (const r of rels) {
                    const full = path.join(root.path, r);
                    if (converting.has(full) || PARTIAL_RE.test(r)) throw skip('busy');
                    const st = fs.statSync(full);
                    if (!SYSTEM_RE.test(path.basename(r)) && now - st.mtimeMs < RECENT_MS) throw skip('busy');
                }
                const unit = await planUnit({ root, name: e.name, isDir: e.isDirectory(), rels, rows, episodeNames });
                if (unit.moves.length) units.push(unit);
            } catch (err) {
                if (!err.skip) throw err;
                skipped.push({ name: e.name, root: root.path, reason: err.skip });
            }
        }
    }

    // two files for one name, or a name already taken on disk: leave the whole unit alone
    const count = new Map();
    for (const u of units) for (const m of u.moves) count.set(fullKey(m.to), (count.get(fullKey(m.to)) || 0) + 1);
    const ok = units.filter((u) => {
        const clash = u.moves.some((m) => count.get(fullKey(m.to)) > 1 || (fullKey(m.from) !== fullKey(m.to) && fs.existsSync(m.to)));
        if (clash) skipped.push({ name: u.name, root: u.root, reason: 'name_taken' });
        return !clash;
    });
    for (const u of ok) u.id = crypto.createHash('sha256').update(JSON.stringify(u.moves)).digest('hex').slice(0, 24);
    return { units: ok, skipped };
}

async function planUnit({ root, name, isDir, rels, rows, episodeNames }) {
    const full = (r) => path.join(root.path, r);
    const target = new Map(); // rel -> { rel, kind }
    const left = [];
    const extrasAt = (r) => r.split('/').slice(0, -1).findIndex((d, i) => i > 0 && EXTRAS_RE.test(d));
    const biggest = new Map(); // item id -> its largest video outside extras
    for (const r of rels) {
        const row = rows.get(full(r));
        if (!row || extrasAt(r) >= 0) continue;
        const size = fs.statSync(full(r)).size;
        if (!biggest.has(row.itemId) || size > biggest.get(row.itemId).size) biggest.set(row.itemId, { r, size });
    }
    const titles = new Set();
    const homes = new Set(); // the title folders videos go to
    const homeOf = (row) => `${safeName(row.title)}${row.year ? ` (${row.year})` : ''}`;

    // 1. videos the library knows
    for (const r of rels) {
        const row = rows.get(full(r));
        if (!row || extrasAt(r) >= 0) continue;
        if (!safeName(row.title)) throw skip('no_title');
        const file = path.basename(r);
        const ext = path.extname(file).toLowerCase();
        const tag = qualityTag(r, row.resolution, row.codec);
        const home = homeOf(row);
        let to;
        if (row.type === 'movie') {
            if (!row.year) throw skip('no_year');
            // remakes share a title: the year in the name must be the film's
            const years = (r.match(/(?<!\d)(?:19|20)\d{2}(?!\d)/g) || []).map(Number);
            if (years.length && !years.some((y) => Math.abs(y - row.year) <= 1)) throw skip('year_differs');
            // a second video in the folder counts as another version only when it is named like the film
            if (biggest.get(row.itemId).r !== r && ![row.norm, normTitle(row.title)].includes(normTitle(parseName(file).title))) throw skip('several_videos');
            to = `${home}/${home}${tag}${ext}`;
        } else {
            if (row.season === null || row.episode === null || /\bS\d{1,2}[ ._-]?E\d{1,3}(?:[ ._-]*E\d|-\d{1,3}\b)/i.test(file)) throw skip('episode_unclear');
            let names;
            try { names = await episodeNames(row.imdbId); } catch (_) { throw skip('no_episode_names'); }
            const ep = safeName(names.get(`${row.season}:${row.episode}`) || '');
            to = `${home}/Season ${pad(row.season)}/${home} - S${pad(row.season)}E${pad(row.episode)}${ep ? ` - ${ep}` : ''}${tag}${ext}`;
        }
        const back = parseMediaPath(to, root.type);
        if (!normTitle(back.title) || back.season !== row.season || back.episode !== row.episode) throw skip('name_unsafe');
        target.set(r, { rel: to, kind: 'video' });
        titles.add(row.title);
        homes.add(home);
    }
    if (!homes.size) throw skip('only_extras');
    const home = homes.size === 1 ? [...homes][0] : null;
    const videos = [...target.entries()];

    // 2. everything else
    for (const r of rels) {
        if (target.has(r)) continue;
        const parts = r.split('/');
        const file = parts[parts.length - 1];
        const inHere = (v) => path.posix.dirname(v) === path.posix.dirname(r);
        const junk = () => target.set(r, { rel: null, kind: 'junk' });
        if (SYSTEM_RE.test(file)) { if (isDir) junk(); continue; }

        // the MP4 made beside an MKV keeps following it (it is not a duplicate)
        const twinOf = /\.mp4$/i.test(file) && videos.find(([v]) => inHere(v) && TWIN_RE.test(v) && stemOf(path.basename(v)) === stemOf(file));
        if (twinOf) { target.set(r, { rel: `${stemOf(twinOf[1].rel)}.mp4`, kind: 'copy' }); continue; }

        const x = extrasAt(r);
        if (SUB_RE.test(file) && x < 0) {
            const beside = videos.filter(([v]) => inHere(v) && file.startsWith(`${stemOf(path.basename(v))}.`))
                .sort((a, b) => b[0].length - a[0].length)[0];
            if (beside) {
                target.set(r, { rel: `${stemOf(beside[1].rel)}${file.slice(stemOf(path.basename(beside[0])).length)}`, kind: 'subtitle' });
                continue;
            }
            const byDir = videos.find(([v]) => parts.slice(1, -1).includes(stemOf(path.basename(v))));
            if (byDir) {
                const stem = stemOf(path.posix.basename(byDir[1].rel));
                target.set(r, { rel: `${path.posix.dirname(byDir[1].rel)}/Subs/${stem}/${file}`, kind: 'subtitle' });
                continue;
            }
            if (root.type === 'movie' && videos.length === 1) {
                const s = parts.findIndex((d, i) => i > 0 && i < parts.length - 1 && SUBS_DIR_RE.test(d));
                target.set(r, { rel: `${home}/Subs/${(s >= 0 ? parts.slice(s + 1) : [file]).join('/')}`, kind: 'subtitle' });
                continue;
            }
        }
        if (x >= 0 && (isVideoFile(file) || SUB_RE.test(file)) && home) {
            const row = rows.get(full(r));
            const season = row ? row.season : parseMediaPath(r, root.type).season;
            const to = `${home}/${root.type === 'series' && season !== null ? `Season ${pad(season)}/` : ''}Extras/${parts.slice(x + 1).join('/')}`;
            if (row) {
                const back = parseMediaPath(to, root.type);
                if (back.season !== row.season || back.episode !== row.episode) throw skip('name_unsafe');
            }
            target.set(r, { rel: to, kind: 'extra' });
            continue;
        }
        if (isVideoFile(file) && SAMPLE_RE.test(r.slice(name.length)) && !rows.has(full(r)) && fs.statSync(full(r)).size < MAX_SAMPLE_BYTES) {
            // the only file of an episode is that episode ("... - The Sample.mkv"), not a sample of it
            const { season, episode } = parseMediaPath(r, root.type);
            const hasWhole = episode === null || videos.some(([v]) => { const row = rows.get(full(v)); return row && row.season === season && row.episode === episode; });
            if (hasWhole) junk();
            else left.push(full(r));
            continue;
        }
        if (JUNK_RE.test(file) || (IMAGE_RE.test(file) && !ARTWORK_RE.test(file))) { junk(); continue; }
        if (IMAGE_RE.test(file) && home && parts.length === 2) { target.set(r, { rel: `${home}/${file}`, kind: 'artwork' }); continue; }
        left.push(full(r));
    }

    const moves = [];
    for (const [r, t] of target) {
        if (t.kind !== 'junk' && nfc(t.rel) === nfc(r)) continue;
        // junk goes to the trash folder of its root; "RUN" becomes the run's id when it is applied
        moves.push({ from: full(r), to: t.kind === 'junk' ? path.join(root.path, TRASH, 'RUN', r) : full(t.rel), kind: t.kind });
    }
    return { name, root: root.path, titles: [...titles], moves, left };
}

module.exports = { buildPlan, safeName, qualityTag, TRASH };
