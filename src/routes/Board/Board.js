// Copyright (C) 2017-2023 Smart code 203358507

const React = require('react');
const classnames = require('classnames');
const { useTranslation } = require('react-i18next');
const useTranslate = require('stremio/common/useTranslate');
const { default: useVisibleCatalogs } = require('stremio/common/useVisibleCatalogs');
const { useStreamingServer, useNotifications, withCoreSuspender, useProfile } = require('stremio/common');
const { EventModal, LiveTvContinueWatchingItem, MainNavBars, MetaItem, MetaRow } = require('stremio/components');
const ContinueWatchingCard = require('stremio/components/ContinueWatchingCard');
const UpcomingCard = require('stremio/components/UpcomingCard');
const useUpNext = require('./useUpNext');
const useUpcoming = require('./useUpcoming');
const HeroCarousel = require('./HeroCarousel');
const { pickHeroItems } = require('./HeroCarousel/pickHeroItems');
const useBoard = require('./useBoard');
const useContinueWatchingPreview = require('./useContinueWatchingPreview');
const { default: useLiveTvContinueWatching } = require('./useLiveTvContinueWatching');
const styles = require('./styles');
const rowPrefs = require('./rowPrefs');
const RowsEditor = require('./RowsEditor');
const { readStored } = require('stremio/common/profileManager');
const { PluginSlot, slot } = require('stremio/plugins');
const { default: StreamingServerWarning } = require('./StreamingServerWarning');

const THRESHOLD = 5;

const Board = () => {
    const { t } = useTranslation();
    const translate = useTranslate();
    const streamingServer = useStreamingServer();
    const continueWatchingPreview = useContinueWatchingPreview();
    const liveTvContinueWatching = useLiveTvContinueWatching();
    const [board, loadBoardRows] = useBoard();
    const notifications = useNotifications();
    const profile = useProfile();
    const liveTvCatalog = React.useMemo(() => ({
        items: (Array.isArray(liveTvContinueWatching.items) ? liveTvContinueWatching.items : [])
            .map((item) => ({ ...item, posterShape: 'landscape' })),
    }), [liveTvContinueWatching.items]);
    // Nuvio-style landscape "Continue watching" cards, with time left and "next up" after the furthest episode watched
    const upNext = useUpNext(continueWatchingPreview.items);
    const continueWatchingLandscape = React.useMemo(() => ({
        ...continueWatchingPreview,
        items: continueWatchingPreview.items.map((item) => ({ ...item, posterShape: 'landscape', upNext: upNext.get(item._id) || null })),
    }), [continueWatchingPreview, upNext]);
    // episodes of this profile's shows airing in the next two weeks
    const upcoming = useUpcoming(continueWatchingPreview.items.length);
    const upcomingCatalog = React.useMemo(() => ({ items: upcoming, deepLinks: { discover: '#/calendar' } }), [upcoming]);
    const hasBoardRows = React.useMemo(() => slot('boardRows').length > 0, []);
    const boardCatalogsOffset =
        (continueWatchingPreview.items.length > 0 ? 1 : 0) +
        (upcoming.length > 0 ? 1 : 0) +
        (liveTvCatalog.items.length > 0 ? 1 : 0) +
        (hasBoardRows ? 1 : 0);
    const showStreamingServerWarning = React.useMemo(() => {
        return streamingServer.settings !== null && streamingServer.settings.type === 'Err' && (
            isNaN(profile.settings.streamingServerWarningDismissed.getTime()) ||
            profile.settings.streamingServerWarningDismissed.getTime() < Date.now());
    }, [profile.settings, streamingServer.settings]);
    const { catalogRows: allRows, scrollContainerRef, onScroll } = useVisibleCatalogs({
        catalogs: board.catalogs,
        loadRange: loadBoardRows,
        leadingRows: boardCatalogsOffset,
        preloadRows: THRESHOLD,
    });
    // per-profile Home rows: drop duplicates, hide and reorder (local to this device)
    const profileId = (readStored() || {}).id;
    const [prefs, setPrefs] = React.useState(() => rowPrefs.load(profileId));
    const [editing, setEditing] = React.useState(false);
    const updatePrefs = React.useCallback((next) => { setPrefs(next); rowPrefs.save(profileId, next); }, [profileId]);
    const catalogRows = React.useMemo(() => rowPrefs.applyRowPrefs(allRows, prefs), [allRows, prefs]);
    const editorRows = React.useMemo(() => rowPrefs.applyRowPrefs(allRows, prefs, { includeHidden: true })
        .filter(({ catalog }) => catalog.content?.type === 'Ready')
        .map(({ catalog }) => ({ key: rowPrefs.rowKey(catalog), title: translate.catalogTitle(catalog) || 'Row', hidden: prefs.hidden.includes(rowPrefs.rowKey(catalog)) })), [allRows, prefs, translate]);
    const excludeIds = React.useMemo(() => continueWatchingPreview.items.map((item) => item.id), [continueWatchingPreview.items]);
    // personalized hero picks reported by boardRows plugins (e.g. For You) — falls back to catalogs when absent
    const [pluginHeroItems, setPluginHeroItems] = React.useState([]);
    const onPluginHeroItems = React.useCallback((items) => {
        setPluginHeroItems(Array.isArray(items) ? items : []);
    }, []);
    // hero banner: personalized picks first, then a mix from the first catalogs, minus watched / Continue watching
    const heroItems = React.useMemo(() => pickHeroItems(
        catalogRows
            .filter(({ catalog }) => catalog.content?.type === 'Ready')
            .slice(0, 4)
            .map(({ catalog }) => catalog.content.content),
        { preferred: pluginHeroItems, exclude: new Set(excludeIds) }
    ), [catalogRows, pluginHeroItems, excludeIds]);
    return (
        <div className={styles['board-container']}>
            <EventModal />
            <MainNavBars className={styles['board-content-container']} route={'board'}>
                <div ref={scrollContainerRef} className={styles['board-content']} onScroll={onScroll}>
                    <HeroCarousel items={heroItems} />
                    {
                        continueWatchingPreview.items.length > 0 ?
                            <MetaRow
                                className={classnames(styles['board-row'], styles['board-row-landscape'], 'animation-fade-in')}
                                title={translate.string('BOARD_CONTINUE_WATCHING')}
                                catalog={continueWatchingLandscape}
                                itemComponent={ContinueWatchingCard}
                                notifications={notifications}
                            />
                            :
                            null
                    }
                    {
                        upcoming.length > 0 ?
                            <MetaRow
                                className={classnames(styles['board-row'], styles['board-row-landscape'], 'animation-fade-in')}
                                title={'Upcoming'}
                                catalog={upcomingCatalog}
                                itemComponent={UpcomingCard}
                            />
                            :
                            null
                    }
                    {
                        liveTvCatalog.items.length > 0 ?
                            <MetaRow
                                className={classnames(styles['board-row'], styles['board-row-landscape'], 'animation-fade-in')}
                                title={translate.string('BOARD_CONTINUE_WATCHING_LIVE')}
                                catalog={liveTvCatalog}
                                itemComponent={LiveTvContinueWatchingItem}
                                notifications={notifications}
                            />
                            :
                            null
                    }
                    {
                        hasBoardRows ?
                            <div className={styles['board-plugin-rows']}>
                                <PluginSlot name={'boardRows'} profileId={profileId} excludeIds={excludeIds} onHeroItems={onPluginHeroItems} />
                            </div>
                            :
                            null
                    }
                    {catalogRows.map(({ catalog, index }) => {
                        switch (catalog.content?.type) {
                            case 'Ready': {
                                return (
                                    <MetaRow
                                        key={index}
                                        className={classnames(styles['board-row'], styles[`board-row-${catalog.content.content[0].posterShape}`], 'animation-fade-in')}
                                        catalog={catalog}
                                        itemComponent={MetaItem}
                                    />
                                );
                            }
                            case 'Err': {
                                if (catalog.content.content !== 'EmptyContent') {
                                    return (
                                        <MetaRow
                                            key={index}
                                            className={classnames(styles['board-row'], 'animation-fade-in')}
                                            catalog={catalog}
                                            message={catalog.content.content}
                                        />
                                    );
                                }
                                return null;
                            }
                            default: {
                                return (
                                    <MetaRow.Placeholder
                                        key={index}
                                        className={classnames(styles['board-row'], styles['board-row-poster'], 'animation-fade-in')}
                                        catalog={catalog}
                                        title={translate.catalogTitle(catalog)}
                                    />
                                );
                            }
                        }
                    })}
                    <div className={styles['customize-row']}>
                        <button type="button" className={styles['customize-button']} onClick={() => setEditing(true)}>{t('HOMEBOT_CUSTOMIZE_ROWS', 'Customize rows')}</button>
                    </div>
                </div>
            </MainNavBars>
            {
                editing ?
                    <RowsEditor
                        rows={editorRows}
                        onToggle={(key) => updatePrefs(rowPrefs.toggleHidden(prefs, key))}
                        onMove={(key, delta) => updatePrefs(rowPrefs.move(prefs, editorRows.map((r) => r.key), key, delta))}
                        onClose={() => setEditing(false)}
                    />
                    :
                    null
            }
            {
                showStreamingServerWarning ?
                    <StreamingServerWarning className={styles['board-warning-container']} />
                    :
                    null
            }
        </div>
    );
};

const BoardFallback = () => (
    <div className={styles['board-container']}>
        <MainNavBars className={styles['board-content-container']} route={'board'} />
    </div>
);

module.exports = withCoreSuspender(Board, BoardFallback);
