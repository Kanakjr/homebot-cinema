// Copyright (C) 2017-2026 HomeBot Cinema
// Collapsible "Releases & Season Packs" section on movie/series title pages with a Season selector dropdown.

const React = require('react');
const PropTypes = require('prop-types');
const { api } = require('stremio/common/serverApi');
const ReleasesList = require('./ReleasesList');
const styles = require('./styles');

const MetaReleasesSection = ({ type, id, meta }) => {
    const [open, setOpen] = React.useState(false);
    const [loading, setLoading] = React.useState(false);
    const [error, setError] = React.useState(null);
    const [data, setData] = React.useState(null);
    const [season, setSeason] = React.useState('all');
    const [seasons, setSeasons] = React.useState([]);

    const mediaType = type === 'series' ? 'series' : 'movie';
    const title = meta && meta.name ? meta.name : '';
    const year = meta && meta.releaseInfo ? String(meta.releaseInfo).slice(0, 4) : '';
    const imdbId = typeof id === 'string' && /^tt\d+$/i.test(id) ? id : null;

    const load = async (selSeason = season) => {
        if (!title && !imdbId) return;
        setLoading(true);
        setError(null);
        try {
            const qs = new URLSearchParams({ type: mediaType });
            if (title) qs.set('title', title);
            if (year && /^\d{4}$/.test(year)) qs.set('year', year);
            if (imdbId) qs.set('imdbId', imdbId);
            if (mediaType === 'series' && selSeason && selSeason !== 'all') qs.set('season', selSeason);
            const res = await api('GET', `/api/torrents/title?${qs.toString()}`);
            setData(res);
            if (Array.isArray(res.seasons) && res.seasons.length && selSeason === 'all') {
                setSeasons(res.seasons);
            }
        } catch (e) {
            setError(e.message);
        } finally {
            setLoading(false);
        }
    };

    const toggle = () => {
        const next = !open;
        setOpen(next);
        if (next && !data && !loading) load('all');
    };

    const onSeasonChange = (val) => {
        setSeason(val);
        load(val);
    };

    if (type !== 'movie' && type !== 'series') return null;

    const metaCtx = {
        type: mediaType,
        title,
        showTitle: mediaType === 'series' ? title : null,
        imdbId,
        year: year && /^\d{4}$/.test(year) ? Number(year) : null,
        poster: meta && meta.poster ? meta.poster : null,
    };

    return (
        <div className={styles['meta-section']}>
            <div className={styles['meta-bar']}>
                <button type="button" className={styles['meta-toggle']} onClick={toggle} aria-expanded={open}>
                    <span>{open ? '▾' : '▸'} {mediaType === 'series' ? 'Search Indexers & Season Packs' : 'Search All Indexers'}</span>
                </button>
                {open && mediaType === 'series' && seasons.length > 0 ? (
                    <select className={styles['select']} value={season} onChange={(e) => onSeasonChange(e.target.value)} aria-label="Filter season">
                        <option value="all">All seasons</option>
                        {seasons.map((s) => (
                            <option key={s} value={String(s)}>Season {String(s).padStart(2, '0')}</option>
                        ))}
                    </select>
                ) : null}
            </div>
            {open ? (
                <div className={styles['meta-body']}>
                    {loading ? <div className={styles['muted']}>Searching Prowlarr indexers…</div> : null}
                    {error ? <div className={styles['error']}>{error}</div> : null}
                    {!loading && data ? (
                        <div>
                            {data.packs && data.packs.length > 0 ? (
                                <div className={styles['meta-group']}>
                                    <div className={styles['meta-heading']}>{mediaType === 'series' ? 'Season Packs & Complete Series' : 'Collections & Packs'}</div>
                                    <ReleasesList items={data.packs} meta={metaCtx} compact />
                                </div>
                            ) : null}
                            <div className={styles['meta-group']}>
                                <div className={styles['meta-heading']}>{mediaType === 'series' ? 'Individual Releases' : 'Releases'}</div>
                                <ReleasesList items={data.releases || []} meta={metaCtx} compact />
                            </div>
                        </div>
                    ) : null}
                </div>
            ) : null}
        </div>
    );
};

MetaReleasesSection.propTypes = {
    type: PropTypes.string,
    id: PropTypes.string,
    meta: PropTypes.object,
};

module.exports = MetaReleasesSection;
