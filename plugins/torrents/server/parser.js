'use strict';
// Pure release-name parser tailored for multi-indexer search, season packs, and swarm-ranked discovery.
// No I/O, no external site or release-group names.

const RES_PATTERNS = [
    ['4K', /\b(2160p|4k|uhd)\b/i],
    ['1080p', /\b(1080p|1080i|fhd)\b/i],
    ['720p', /\b720p\b/i],
    ['480p', /\b(480p|576p|sd)\b/i],
];

const SOURCE_PATTERNS = [
    ['Remux', /\bremux\b/i],
    ['BluRay', /\b(blu[ -]?ray|bdrip|brrip|bd25|bd50)\b/i],
    ['WEB-DL', /\b(web[ -]?dl|webdl|amzn|atvp|dsnp|hmax|nf)\b/i],
    ['WEBRip', /\bweb[ -]?rip\b/i],
    ['WEB', /\bweb\b/i],
    ['HDTV', /\bhdtv\b/i],
    ['DVD', /\b(dvdrip|dvd|dvdscr)\b/i],
];

const FOREIGN_LANGS = [
    ['Hindi', /\b(hindi|hin|bollywood)\b/i],
    ['Tamil', /\b(tamil|tam)\b/i],
    ['Telugu', /\b(telugu|tel)\b/i],
    ['Malayalam', /\b(malayalam|mal)\b/i],
    ['Kannada', /\b(kannada|kan)\b/i],
    ['Bengali', /\b(bengali|bangla|ben)\b/i],
    ['Punjabi', /\b(punjabi|pun)\b/i],
    ['Marathi', /\b(marathi|mar)\b/i],
    ['Korean', /\b(korean|kor|k-?drama)\b/i],
    ['Japanese', /\b(japanese|jpn|jap)\b/i],
    ['Chinese', /\b(chinese|mandarin|cantonese|chi|cmn|yue)\b/i],
    ['Spanish', /\b(spanish|spa|castellano|latino)\b/i],
    ['French', /\b(french|fre|fra|vff|truefrench)\b/i],
    ['German', /\b(german|ger|deu)\b/i],
    ['Italian', /\b(italian|ita)\b/i],
    ['Portuguese', /\b(portuguese|por|dublado)\b/i],
    ['Russian', /\b(russian|rus)\b/i],
    ['Turkish', /\b(turkish|tur)\b/i],
    ['Arabic', /\b(arabic|ara)\b/i],
    ['Thai', /\b(thai|tha)\b/i],
    ['Indonesian', /\b(indonesian|ind)\b/i],
    ['Persian', /\b(persian|farsi|per)\b/i],
    ['Polish', /\b(polish|pol)\b/i],
    ['Swedish', /\b(swedish|swe)\b/i],
    ['Norwegian', /\b(norwegian|nor)\b/i],
    ['Danish', /\b(danish|dan)\b/i],
    ['Dutch', /\b(dutch|dut|nld)\b/i],
];

const WEB_PREFIX_RE = /^\s*\[?\s*www\.[a-z0-9-]+(?:\.[a-z0-9-]+)+\s*\]?\s*[-–—_:|]*\s*/i;
const MULTI_SEASON_RE = /\bS(\d{1,2})\s*[-–—to]+\s*S?(\d{1,2})\b/i;
const SEASON_WORD_RANGE_RE = /\bSeasons?\s*(\d{1,2})\s*[-–—to]+\s*(\d{1,2})\b/i;
const EP_RANGE_RE = /\bS(\d{1,2})[ ._-]?E(\d{1,3})\s*[-–—]\s*E?(\d{1,3})\b/i;
const EP_SINGLE_RE = [
    /\bS(\d{1,2})[ ._-]?EP?(\d{1,3})\b/i,
    /\b(\d{1,2})x(\d{2,3})\b/i,
    /\bSeason[ ._-]?(\d{1,2})[ ._-]*(?:Episode|Ep)[ ._-]?(\d{1,3})\b/i,
];
const TRAILING_EP_RE = /\s+[-–—]\s+(\d{1,3})(?:\s|$)/;
const SEASON_ONLY_RE = [
    /\bS(\d{1,2})\b(?![ ._-]?E\d)/i,
    /\bSeason[ ._-]?(\d{1,2})\b/i,
];
const COMPLETE_RE = /\b(complete|full[ ._-]?season|complete[ ._-]?series|season[ ._-]?pack|batch|boxset|box[ ._-]?set|trilogy|collection|anthology)\b/i;
const EXTRA_CUT_RE = /\b(proper|repack|internal|extended|unrated|remastered|imax|hybrid|uncut|directors[ ._-]?cut|esub|hcsub|subbed|dubbed|dual[ ._-]?audio|multi[ ._-]?lang|multi|10bit|8bit|hdr|hdr10|dv|dovi|dolby|atmos|truehd|ddp\d?|ac3|aac|dts|flac|opus|mp4|mkv|avi|v[23]|hq|pre|h[ .]?264|h[ .]?265|x264|x265|hevc|av1)\b/i;
const YEAR_RE = /(?:^|[\s([.\-_])((?:19|20)\d{2})(?=$|[\s)\].\-_])/g;

function normalizeText(raw) {
    return String(raw || '')
        .replace(WEB_PREFIX_RE, '')
        .replace(/\[[^\]]*\]/g, ' ')
        .replace(/_/g, ' ')
        .replace(/(?<=\S)\.(?=\S)/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function cleanTitle(t) {
    return String(t || '')
        .replace(/[\s\-–—_.([{+|/:]+$/g, '')
        .replace(/^[\s\-–—_.)\]}+|/:]+/, '')
        .trim();
}

function normKey(t) {
    return String(t || '')
        .toLowerCase()
        .replace(/&/g, ' and ')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
}

function parseRelease(rawTitle, categoryIds = []) {
    const raw = String(rawTitle || '');
    const s = normalizeText(raw);
    const cats = Array.isArray(categoryIds) ? categoryIds.map(Number).filter(Number.isFinite) : [];
    const catIsTv = cats.some((c) => c >= 5000 && c < 6000);
    const catIsMovie = cats.some((c) => c >= 2000 && c < 3000);
    const catIsForeign = cats.some((c) => c === 2070 || c === 2010 || c === 5070 || c === 5080);

    let season = null;
    let seasonEnd = null;
    let episode = null;
    let episodeEnd = null;
    let isPack = false;
    let isComplete = COMPLETE_RE.test(s);
    let cutAt = s.length;

    const ms = MULTI_SEASON_RE.exec(s) || SEASON_WORD_RANGE_RE.exec(s);
    if (ms) {
        season = Number(ms[1]);
        seasonEnd = Number(ms[2]);
        isPack = true;
        isComplete = true;
        cutAt = Math.min(cutAt, ms.index);
    } else {
        const er = EP_RANGE_RE.exec(s);
        if (er) {
            season = Number(er[1]);
            episode = Number(er[2]);
            episodeEnd = Number(er[3]);
            isPack = true;
            cutAt = Math.min(cutAt, er.index);
        } else {
            let ep = null;
            for (const re of EP_SINGLE_RE) {
                const m = re.exec(s);
                if (m && (!ep || m.index < ep.index)) ep = { index: m.index, season: Number(m[1]), episode: Number(m[2]) };
            }
            if (ep) {
                season = ep.season;
                episode = ep.episode;
                cutAt = Math.min(cutAt, ep.index);
            } else {
                for (const re of SEASON_ONLY_RE) {
                    const m = re.exec(s);
                    if (m) {
                        season = Number(m[1]);
                        isPack = true;
                        cutAt = Math.min(cutAt, m.index);
                        break;
                    }
                }
            }
        }
    }

    if (isComplete && !episode) isPack = true;

    let year = null;
    let yearIdx = -1;
    YEAR_RE.lastIndex = 0;
    for (let m = YEAR_RE.exec(s); m; m = YEAR_RE.exec(s)) {
        const num = Number(m[1]);
        const pos = m.index + m[0].indexOf(m[1]);
        // Skip leading titles that are themselves years (e.g. "2012 (2009)") unless later marker exists.
        if (pos > 0 && num >= 1920 && num <= new Date().getFullYear() + 2) {
            year = num;
            yearIdx = m.index;
            break;
        }
    }
    if (yearIdx > 0) cutAt = Math.min(cutAt, yearIdx);

    let resolution = null;
    for (const [label, re] of RES_PATTERNS) {
        const m = re.exec(s);
        if (m) {
            if (!resolution) resolution = label;
            if (m.index > 0) cutAt = Math.min(cutAt, m.index);
            break;
        }
    }

    let source = null;
    for (const [label, re] of SOURCE_PATTERNS) {
        const m = re.exec(s);
        if (m) {
            if (!source) source = label;
            if (m.index > 0) cutAt = Math.min(cutAt, m.index);
            break;
        }
    }

    let codec = null;
    const cm = /\b(hevc|x265|h[ .]?265|av1|x264|h[ .]?264|avc|xvid)\b/i.exec(s);
    if (cm) {
        if (/hevc|265/i.test(cm[1])) codec = 'HEVC';
        else if (/av1/i.test(cm[1])) codec = 'AV1';
        else if (/264|avc/i.test(cm[1])) codec = 'H.264';
        else codec = 'XviD';
        if (cm.index > 0) cutAt = Math.min(cutAt, cm.index);
    }

    let hdr = null;
    if (/\b(dv|dovi|dolby[ .]?vision)\b/i.test(s)) hdr = 'DV';
    else if (/\bhdr10(\+|plus)\b/i.test(s)) hdr = 'HDR10+';
    else if (/\b(hdr10|hdr)\b/i.test(s)) hdr = 'HDR';

    const audio = [];
    if (/\batmos\b/i.test(s)) audio.push('Atmos');
    if (/\btrue[ -]?hd\b/i.test(s)) audio.push('TrueHD');
    if (/\bdts(-?hd)?\b/i.test(s)) audio.push('DTS');
    if (/\b(ddp|dd\+|e-?ac-?3)/i.test(s)) audio.push('DD+');
    if (/\b(ac-?3|dd ?5[. ]?1)\b/i.test(s)) audio.push('AC3');
    if (/\baac\b/i.test(s)) audio.push('AAC');

    const languages = [];
    for (const [lang, re] of FOREIGN_LANGS) {
        if (re.test(s)) languages.push(lang);
    }
    const isDualAudio = /\b(dual[ ._-]?audio|multi[ ._-]?audio|multi[ ._-]?lang)\b/i.test(s);
    const hasEnglish = /\b(english|eng)\b/i.test(s);
    const isForeign = languages.length > 0 || (catIsForeign && !hasEnglish);

    if (!season && episode === null) {
        const te = TRAILING_EP_RE.exec(s);
        if (te && te.index > 3) {
            episode = Number(te[1]);
            cutAt = Math.min(cutAt, te.index);
        }
    }

    const completeMatch = COMPLETE_RE.exec(s);
    if (completeMatch && completeMatch.index > 0 && !season && !yearIdx) {
        cutAt = Math.min(cutAt, completeMatch.index);
    }
    const extraCut = EXTRA_CUT_RE.exec(s);
    if (extraCut && extraCut.index > 2) {
        cutAt = Math.min(cutAt, extraCut.index);
    }
    const langMatch = languages.length ? FOREIGN_LANGS.find(([l]) => l === languages[0])[1].exec(s) : null;
    if (langMatch && langMatch.index > 2) {
        cutAt = Math.min(cutAt, langMatch.index);
    }

    const title = cleanTitle(s.slice(0, cutAt)) || cleanTitle(s);
    // Flag CAM/TS/TC even when an uploader prefixes "1080p" (e.g. "Movie.2026.1080p.V2.CAM.x264").
    const isCam = /\b(cam|camrip|hdcam|telesync|hdts|telecine|hdtc|workprint)\b/i.test(s)
        || (/\b(ts|tc)\b/i.test(s) && !/\b(blu[ -]?ray|remux|web[ -]?dl)\b/i.test(s));
    const isCamTagged = /\b(camrip|hdcam|telesync|hdts|hdtc|workprint)\b/i.test(s);

    let type = 'movie';
    if (season !== null || episode !== null) type = 'series';
    else if (catIsTv && !catIsMovie) type = 'series';
    else if (catIsMovie) type = 'movie';

    let kind = 'movie';
    if (type === 'series') {
        kind = isPack ? 'pack' : 'episode';
    } else if (/\b(trilogy|collection|anthology|complete)\b/i.test(s)) {
        kind = 'pack';
    }

    let packLabel = null;
    if (season !== null && seasonEnd !== null) {
        packLabel = `S${String(season).padStart(2, '0')}–S${String(seasonEnd).padStart(2, '0')}`;
    } else if (season !== null && episode !== null && episodeEnd !== null) {
        packLabel = `S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}–E${String(episodeEnd).padStart(2, '0')}`;
    } else if (season !== null && isPack) {
        packLabel = `S${String(season).padStart(2, '0')} Pack`;
    } else if (isComplete && type === 'series') {
        packLabel = 'Complete Series';
    } else if (kind === 'pack') {
        packLabel = 'Collection';
    }

    return {
        raw,
        title,
        normTitle: normKey(title),
        year,
        type,
        kind,
        season,
        seasonEnd,
        episode,
        episodeEnd,
        isPack,
        isComplete,
        packLabel,
        resolution,
        source,
        codec,
        hdr,
        audio,
        languages,
        isDualAudio,
        isForeign,
        isCam,
        isCamTagged,
    };
}

module.exports = { parseRelease, normKey, cleanTitle };
