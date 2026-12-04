// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "offline": download titles from any title page (the bar's button, each episode's button and its right-click
// menu). Titles the server does not hold yet are fetched there first (POST /api/offline/fetch), the rest download now.

const React = require('react');
const { api: serverApi } = require('stremio/common/serverApi');
const { selectedProfileId } = require('stremio/common/qualityProfile');
const { videosToRequest, fetchBody, entriesFromFetch, fetchNote, wordsFor } = require('./logic');
const { offlineApiV2 } = require('./api');
const { useSubtitlePrefs } = require('./useSubtitlePrefs');
const { toast } = require('./toast');

/** { take(videos, byVid), busy }: take asks for the videos not downloaded or on their way, and says what happened.
 *  Everything already here or on its way: it opens the downloads instead. qualityProfileId: the bar's choice (else the
 *  one remembered on this device, else the server's default). */
function useTake(meta, qualityProfileId) {
    const prefs = useSubtitlePrefs();
    const [busy, setBusy] = React.useState(false);
    const take = React.useCallback(async (videos, byVid) => {
        const app = offlineApiV2();
        if (!app || !meta) return;
        const wanted = videosToRequest(videos, byVid);
        if (!wanted.length) { app.open(); return; }
        setBusy(true);
        try {
            const profileId = Number.isInteger(qualityProfileId) ? qualityProfileId : selectedProfileId();
            const answer = await serverApi('POST', '/api/offline/fetch', fetchBody(meta, wanted, profileId));
            const entries = entriesFromFetch(meta, wanted, answer, prefs);
            app.add(entries);
            toast(fetchNote(entries, wordsFor(app)));
        } catch (e) {
            toast(e.status === 403 ? 'Downloads are off for kids profiles.' : `The server could not be asked: ${e.message}`);
        } finally {
            setBusy(false);
        }
    }, [meta, qualityProfileId, prefs]);
    return { take, busy };
}

module.exports = { useTake };
