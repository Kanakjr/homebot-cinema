// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "offline": the subtitles to save with downloads, from the profile's player setting (Settings › Player).

const React = require('react');
const useProfile = require('stremio/common/useProfile');
const { subtitlePrefs } = require('./logic');

/** { subLangs, subPick } for the active profile. */
function useSubtitlePrefs() {
    const profile = useProfile();
    const lang = profile && profile.settings ? profile.settings.subtitlesLanguage : null;
    return React.useMemo(() => subtitlePrefs(lang), [lang]);
}

module.exports = { useSubtitlePrefs };
