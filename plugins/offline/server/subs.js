'use strict';
// Plugin "offline": subtitles to save next to a download. Pure helpers (tested in test/offline.nt.js); the routes are in
// index.js. Sources, best first: subtitle files that came with the release on the server, then the household's
// subtitle addons (asked with the file's OpenSubtitles hash, so the timing fits this release).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// 2-letter (639-1) and bibliographic (639-2/B) codes -> the 3-letter code mpv and the addons use (639-2/T)
const ISO1 = {
    en: 'eng', hi: 'hin', es: 'spa', fr: 'fra', de: 'deu', it: 'ita', pt: 'por', ru: 'rus', ja: 'jpn', ko: 'kor', zh: 'zho',
    ar: 'ara', nl: 'nld', sv: 'swe', no: 'nor', nb: 'nob', da: 'dan', fi: 'fin', pl: 'pol', tr: 'tur', el: 'ell', he: 'heb',
    cs: 'ces', hu: 'hun', ro: 'ron', th: 'tha', vi: 'vie', id: 'ind', ms: 'msa', ta: 'tam', te: 'tel', ml: 'mal', kn: 'kan',
    bn: 'ben', mr: 'mar', gu: 'guj', pa: 'pan', ur: 'urd', fa: 'fas', uk: 'ukr', bg: 'bul', hr: 'hrv', sr: 'srp', sk: 'slk',
    sl: 'slv', et: 'est', lv: 'lav', lt: 'lit', is: 'isl', ca: 'cat', eu: 'eus', gl: 'glg', tl: 'tgl',
};
const BIBLIO = { ger: 'deu', fre: 'fra', chi: 'zho', dut: 'nld', gre: 'ell', cze: 'ces', rum: 'ron', per: 'fas', slo: 'slk', ice: 'isl', may: 'msa', baq: 'eus', pob: 'por' };
const NAMES = {
    english: 'eng', hindi: 'hin', spanish: 'spa', french: 'fra', german: 'deu', italian: 'ita', portuguese: 'por', russian: 'rus',
    japanese: 'jpn', korean: 'kor', chinese: 'zho', arabic: 'ara', dutch: 'nld', swedish: 'swe', norwegian: 'nor', danish: 'dan',
    finnish: 'fin', polish: 'pol', turkish: 'tur', greek: 'ell', hebrew: 'heb', czech: 'ces', hungarian: 'hun', romanian: 'ron',
    thai: 'tha', vietnamese: 'vie', indonesian: 'ind', malay: 'msa', tamil: 'tam', telugu: 'tel', malayalam: 'mal',
    kannada: 'kan', bengali: 'ben', marathi: 'mar', urdu: 'urd', persian: 'fas', ukrainian: 'ukr',
};

/** A language code or English name ("en", "eng", "ger", "en-US", "English") -> 3-letter code, or null. */
function normLang(v) {
    const s = String(v || '').trim().toLowerCase();
    if (!s) return null;
    if (NAMES[s]) return NAMES[s];
    const base = s.split(/[-_]/)[0];
    if (ISO1[base]) return ISO1[base];
    if (BIBLIO[base]) return BIBLIO[base];
    return /^[a-z]{3}$/.test(base) ? base : null;
}

/** "eng,hin" / ["en","hindi"] -> ['eng','hin']: known codes only, no repeats, at most 4. */
function parseLangs(v) {
    const list = Array.isArray(v) ? v : String(v || '').split(',');
    return [...new Set(list.map(normLang).filter(Boolean))].slice(0, 4);
}

const SUB_EXT = /\.(srt|ass|ssa|vtt)$/i;
const VIDEO_EXT = /\.(mkv|mp4|m4v|avi|mov|webm|ts|m2ts|wmv)$/i;
const SUB_DIRS = ['subs', 'subtitles'];

/** Language from the words around a subtitle file's name ("en", "eng.forced", "2_English"), or null. */
function langFromTags(tags) {
    for (const t of tags) {
        const l = normLang(String(t).replace(/^\d+[_. -]*/, ''));
        if (l && l !== 'sdh' && l !== 'cc') return l;
    }
    return null;
}

/** Subtitle files that came with a video: beside it with the same name (Name.srt, Name.en.srt, Name.English.forced.srt),
 *  in Subs/<Name>/ (season packs), or loose in Subs/ when the folder holds only this one video.
 *  [{ path, lang (3-letter or null), forced }]. `fsx` is for tests. */
function sidecarsFor(videoPath, fsx = fs) {
    const dir = path.dirname(videoPath);
    const stem = path.basename(videoPath, path.extname(videoPath));
    const list = (d) => { try { return fsx.readdirSync(d, { withFileTypes: true }); } catch (_) { return []; } };
    const entries = list(dir);
    const out = [];
    const add = (p, tags) => out.push({ path: p, lang: langFromTags(tags), forced: tags.some((t) => /forced/i.test(t)) });
    for (const e of entries) {
        if (!e.isFile() || !SUB_EXT.test(e.name)) continue;
        const base = e.name.replace(SUB_EXT, '');
        if (base !== stem && !base.startsWith(`${stem}.`)) continue;
        add(path.join(dir, e.name), base.slice(stem.length).split('.').filter(Boolean));
    }
    const onlyVideo = entries.filter((e) => e.isFile() && VIDEO_EXT.test(e.name)).length === 1;
    for (const e of entries) {
        if (!e.isDirectory() || !SUB_DIRS.includes(e.name.toLowerCase())) continue;
        const subDir = path.join(dir, e.name);
        const inner = list(subDir);
        const mine = inner.find((x) => x.isDirectory() && x.name === stem);
        const files = mine ? list(path.join(subDir, mine.name)).map((x) => ({ x, d: path.join(subDir, mine.name) }))
            : (onlyVideo ? inner.map((x) => ({ x, d: subDir })) : []);
        for (const { x, d } of files) {
            if (x.isFile() && SUB_EXT.test(x.name)) add(path.join(d, x.name), x.name.replace(SUB_EXT, '').split(/[.]/));
        }
    }
    return out;
}

/** OpenSubtitles "moviehash": the file size plus every little-endian 64-bit word of the first and last 64 KB,
 *  mod 2^64, as 16 hex digits. null for files under 128 KB or unreadable ones. */
function osHash(file, fsx = fs) {
    const CHUNK = 65536;
    let fd;
    try {
        fd = fsx.openSync(file, 'r');
        const size = fsx.fstatSync(fd).size;
        if (size < CHUNK * 2) return null;
        let h = BigInt(size);
        for (const at of [0, size - CHUNK]) {
            const buf = Buffer.alloc(CHUNK);
            fsx.readSync(fd, buf, 0, CHUNK, at);
            for (let i = 0; i < CHUNK; i += 8) h = (h + buf.readBigUInt64LE(i)) & 0xFFFFFFFFFFFFFFFFn;
        }
        return h.toString(16).padStart(16, '0');
    } catch (_) {
        return null;
    } finally {
        if (fd !== undefined) try { fsx.closeSync(fd); } catch (_) { /* already closed */ }
    }
}

/** Base URLs of the household's addons that offer subtitles for this type and IMDb ids. */
function subtitleAddons(addons, type) {
    const out = [];
    for (const a of Array.isArray(addons) ? addons : []) {
        const m = a && a.manifest;
        const url = a && typeof a.transportUrl === 'string' ? a.transportUrl : '';
        if (!m || !/^https?:\/\//i.test(url)) continue;
        const ok = (m.resources || []).some((r) => {
            if (r === 'subtitles') return (m.types || []).includes(type) && (!m.idPrefixes || m.idPrefixes.includes('tt'));
            if (!r || r.name !== 'subtitles') return false;
            const types = r.types || m.types || [];
            const prefixes = r.idPrefixes || m.idPrefixes;
            return types.includes(type) && (!prefixes || prefixes.includes('tt'));
        });
        if (ok) out.push(url.replace(/\/manifest\.json$/i, '').replace(/\/+$/, ''));
    }
    return out;
}

/** The addon-protocol request for a file's subtitles: /subtitles/<type>/<videoId>/<extra>.json. */
function subtitlesUrl(base, type, videoId, { hash, size, filename } = {}) {
    const extra = [hash ? `videoHash=${hash}` : '', size ? `videoSize=${size}` : '', filename ? `filename=${encodeURIComponent(filename)}` : '']
        .filter(Boolean).join('&');
    return `${base}/subtitles/${type}/${videoId}${extra ? `/${extra}` : ''}.json`;
}

/** Choose what to save: per language asked for, a release file first (forced-only tracks last), then the addons' first
 *  answer; plus the release's one untagged file (lang null), which usually is the main language.
 *  candidates: [{ source: 'release'|'addon', lang, forced?, src }] in order of preference. */
function choose(candidates, langs) {
    const out = [];
    for (const lang of langs) {
        const mine = candidates.filter((c) => c.lang === lang);
        const best = mine.find((c) => c.source === 'release' && !c.forced) || mine.find((c) => c.source === 'addon') || mine[0];
        if (best) out.push(best);
    }
    const untagged = candidates.find((c) => c.source === 'release' && !c.lang && !c.forced);
    if (untagged) out.push(untagged);
    return out;
}

/** Opaque key for one subtitle of one file: never a path or URL, never ending in a media extension. */
const keyOf = (fileId, src) => crypto.createHash('sha256').update(`${fileId}\n${src}`).digest('hex').slice(0, 24);

module.exports = { normLang, parseLangs, sidecarsFor, osHash, subtitleAddons, subtitlesUrl, choose, keyOf, SUB_EXT };
