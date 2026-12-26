// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "tidy": wording for the Tidy up page. Pure functions.

const REASONS = {
    in_transmission: 'Transmission still holds these files. In Transmission, use Remove (not Trash data and remove), then check again.',
    not_identified: 'Not matched to a title yet. Use Identify on its page in the server library.',
    busy: 'Still being written or converted. Try again later.',
    unreadable: 'Holds a link or a folder that cannot be read.',
    no_title: 'The title cannot be used as a file name.',
    no_year: 'The film has no year yet.',
    year_differs: 'The year in the name is not the matched film\'s year. Check the match.',
    several_videos: 'Holds other videos that are not named like the film.',
    episode_unclear: 'Holds an episode whose number is unclear, or two episodes in one file.',
    no_episode_names: 'The episode names could not be loaded. Try again later.',
    name_unsafe: 'The library would not recognise the new name.',
    only_extras: 'Holds only extras.',
    name_taken: 'Another file already has, or would get, the same name.',
};
const ERRORS = {
    transmission_unreachable: 'Transmission is not answering, so it is not known which files it still uses. Nothing was changed.',
    scan_running: 'The library is being scanned. Try again in a minute.',
    already_running: 'Tidying is already running.',
    changed_since_preview: 'Some titles changed since the preview and were left alone. Check again.',
    target_exists: 'a file with the new name already exists',
    title_clash: 'another title in the library already uses this name',
    name_would_not_parse: 'the library would not recognise the new name',
};

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const reasonText = (code) => REASONS[code] || code;
const errorText = (code) => ERRORS[code] || code;

/** "/TV/Lost/a.mkv" below root "/TV" -> "Lost/a.mkv" */
const below = (root, p) => (p.startsWith(`${root}/`) ? p.slice(root.length + 1) : p);

function unitSummary(unit) {
    const n = (kind) => unit.moves.filter((m) => m.kind === kind).length;
    const parts = [];
    const videos = n('video') + n('copy');
    if (videos) parts.push(plural(videos, 'video'));
    if (n('extra')) parts.push(plural(n('extra'), 'extra'));
    if (n('subtitle')) parts.push(plural(n('subtitle'), 'subtitle'));
    if (n('artwork')) parts.push(plural(n('artwork'), 'picture'));
    if (n('junk')) parts.push(`${plural(n('junk'), 'junk file')} to clear`);
    if (unit.left.length) parts.push(`${plural(unit.left.length, 'unknown file')} left in place`);
    return parts.join(' · ');
}

module.exports = { reasonText, errorText, below, unitSummary, plural };
