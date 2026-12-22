// Copyright (C) 2017-2026 HomeBot Cinema
// Which titles go into the Home hero banner. Pure function so it can be unit tested (tests/heroPicker.spec.js).
//
// Rules:
//  - when personalized `preferred` items are provided (e.g. from the For You plugin), lead with them first
//  - remaining slots fall back to the top of the first few catalogs (round-robin)
//  - only movies and series with an IMDb id (the backdrop and logo art are looked up by IMDb id)
//  - skip anything the profile has already watched, and anything already in "Continue watching"
//  - no catalog supplies more than its fair share, and no title appears twice

const LOOK_AT = 8; // only the top of each catalog is considered
const MAX_SLIDES = 8;

const usable = (item) => Boolean(item) && /^tt\d+/.test(item.id) && (item.type === 'movie' || item.type === 'series') && item.watched !== true;

const pickHeroItems = (catalogs, { preferred = [], exclude = new Set(), maxSlides = MAX_SLIDES } = {}) => {
    const seen = new Set(exclude);
    const out = [];

    // Lead with personalized picks for this profile when available
    for (const item of (Array.isArray(preferred) ? preferred : [])) {
        if (out.length >= maxSlides) break;
        if (!usable(item) || seen.has(item.id)) continue;
        seen.add(item.id);
        out.push(item);
    }

    const lists = (catalogs || []).map((c) => (Array.isArray(c) ? c.slice(0, LOOK_AT) : [])).filter((l) => l.length > 0);
    if (lists.length === 0 || out.length >= maxSlides) return out;
    const cap = Math.max(2, Math.ceil(maxSlides / lists.length));
    const taken = lists.map(() => 0);
    for (let rank = 0; rank < LOOK_AT && out.length < maxSlides; rank++) {
        lists.forEach((list, c) => {
            const item = list[rank];
            if (out.length >= maxSlides || taken[c] >= cap || !usable(item) || seen.has(item.id)) return;
            seen.add(item.id);
            taken[c] += 1;
            out.push(item);
        });
    }
    return out;
};

module.exports = { pickHeroItems, MAX_SLIDES };
