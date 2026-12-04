// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "offline", in a web browser: subtitles as WebVTT, the only format a <track> plays. SubRip and ASS/SSA files are
// converted (ASS loses its styling and positions); WebVTT is kept as it is. Tested in test/browser.spec.js.

/** Text from subtitle bytes: UTF-8 (with or without a BOM), else Windows-1252 (old SubRip files). */
function decodeSubtitle(bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(u8).replace(/^\uFEFF/, '');
    } catch (_) {
        return new TextDecoder('windows-1252').decode(u8);
    }
}

const pad = (n, w = 2) => String(n).padStart(w, '0');

/** "0:01:02.50" (ASS) -> "00:01:02.500". */
function assTime(t) {
    const m = /^(\d+):(\d{1,2}):(\d{1,2})[.,](\d{1,3})$/.exec(String(t).trim());
    if (!m) return null;
    const frac = m[4].length === 2 ? `${m[4]}0` : m[4].padEnd(3, '0');
    return `${pad(m[1])}:${pad(m[2])}:${pad(m[3])}.${frac}`;
}

function srtToVtt(s) {
    const blocks = s.replace(/\r\n?/g, '\n').split(/\n{2,}/);
    const out = ['WEBVTT', ''];
    for (const b of blocks) {
        const lines = b.split('\n').filter((l, i, a) => !(i === 0 && /^\d+$/.test(l.trim()) && a.length > 1));
        const ti = lines.findIndex((l) => l.includes('-->'));
        if (ti < 0) continue;
        const time = lines[ti].replace(/(\d{1,2}:\d{2}:\d{2}),(\d{1,3})/g, (_, a, ms) => `${a.padStart(8, '0')}.${ms.padEnd(3, '0')}`);
        const body = lines.slice(ti + 1).join('\n').replace(/\{\\[^}]*\}/g, '').trim();
        if (body) out.push(time.trim(), body.replace(/-->/g, '->'), '');
    }
    return out.join('\n');
}

function assToVtt(s) {
    const out = ['WEBVTT', ''];
    let fmt = null;
    let inEvents = false;
    for (const raw of s.replace(/\r\n?/g, '\n').split('\n')) {
        const line = raw.trim();
        if (/^\[.*\]$/.test(line)) { inEvents = /^\[events\]$/i.test(line); continue; }
        if (!inEvents) continue;
        if (/^format:/i.test(line)) { fmt = line.slice(7).split(',').map((x) => x.trim().toLowerCase()); continue; }
        if (!/^dialogue:/i.test(line) || !fmt) continue;
        const parts = line.slice(9).split(',');
        const textAt = fmt.indexOf('text');
        const get = (k) => (parts[fmt.indexOf(k)] || '').trim();
        const start = assTime(get('start'));
        const end = assTime(get('end'));
        const body = parts.slice(textAt).join(',')
            .replace(/\{[^}]*\}/g, '')
            .replace(/\\[Nn]/g, '\n')
            .replace(/\\h/g, ' ')
            .trim();
        if (start && end && body) out.push(`${start} --> ${end}`, body.replace(/-->/g, '->'), '');
    }
    return out.join('\n');
}

/** Any subtitle text -> WebVTT ('' when nothing in it could be read). */
function toVtt(s) {
    const t = String(s || '').replace(/^\uFEFF/, '');
    if (/^WEBVTT/.test(t)) return t;
    const vtt = /\[script info\]|\[events\]/i.test(t) ? assToVtt(t) : srtToVtt(t);
    return vtt.split('\n').length > 2 ? vtt : '';
}

module.exports = { decodeSubtitle, toVtt, assTime };
