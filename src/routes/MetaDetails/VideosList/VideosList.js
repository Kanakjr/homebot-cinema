// Copyright (C) 2017-2023 Smart code 203358507

const React = require('react');
const PropTypes = require('prop-types');
const classnames = require('classnames');
const { t } = require('i18next');
const { useCore } = require('stremio/core');
const { useProfile } = require('stremio/common');
const { Image, SearchBar, Toggle, Video } = require('stremio/components');
const { PluginSlot } = require('stremio/plugins');
const SeasonsBar = require('./SeasonsBar');
const { default: EpisodePicker } = require('../EpisodePicker');
const styles = require('./styles');

const VideosList = ({ className, metaItem, libraryItem, season, seasonOnSelect, selectedVideoId, toggleNotifications, scrollMemoryRef, titleKey }) => {
    const core = useCore();
    const profile = useProfile();
    const showNotificationsToggle = React.useMemo(() => {
        return metaItem?.content?.content?.inLibrary && metaItem?.content?.content?.videos?.length;
    }, [metaItem]);
    // HomeBot: the title, for plugin buttons on each episode (slots videoRowActions, videoMenuItems)
    const meta = metaItem && metaItem.content && metaItem.content.type === 'Ready' ? metaItem.content.content : null;
    const videos = React.useMemo(() => {
        return metaItem && metaItem.content.type === 'Ready' ?
            metaItem.content.content.videos
            :
            [];
    }, [metaItem]);
    const seasons = React.useMemo(() => {
        return videos
            .map(({ season }) => season)
            .filter((season, index, seasons) => {
                return season !== null &&
                    !isNaN(season) &&
                    typeof season === 'number' &&
                    seasons.indexOf(season) === index;
            })
            .sort((a, b) => (a || Number.MAX_SAFE_INTEGER) - (b || Number.MAX_SAFE_INTEGER));
    }, [videos]);
    const selectedSeason = React.useMemo(() => {
        if (seasons.includes(season)) {
            return season;
        }

        const video = videos?.find((video) => video.id === libraryItem?.state.video_id);

        if (video && video.season && seasons.includes(video.season)) {
            return video.season;
        }

        const nonSpecialSeasons = seasons.filter((season) => season !== 0);
        if (nonSpecialSeasons.length > 0) {
            return nonSpecialSeasons[0];
        }

        if (seasons.length > 0) {
            return seasons[0];
        }

        return null;
    }, [seasons, season, videos, libraryItem]);
    const videosForSeason = React.useMemo(() => {
        return videos
            .filter((video) => {
                return selectedSeason === null || video.season === selectedSeason;
            })
            .sort((a, b) => {
                return a.episode - b.episode;
            });
    }, [videos, selectedSeason]);

    const seasonWatched = React.useMemo(() => {
        return videosForSeason.every((video) => video.watched);
    }, [videosForSeason]);

    const nextUpVideoId = React.useMemo(() => {
        const st = libraryItem?.state || {};
        const current = st.video_id;
        const offset = Number(st.timeOffset) || 0;
        const duration = Number(st.duration) || 0;
        const progress = duration > 0 ? offset / duration : 0;
        if (current && offset > 1 && progress < 0.9) return current;
        const firstUnwatched = videos.find((v) => !v.watched && (v.season > 0 || seasons.length === 1));
        return firstUnwatched ? firstUnwatched.id : null;
    }, [libraryItem, videos, seasons]);

    const seriesRuntime = metaItem?.content?.content?.runtime || null;

    const videosContainerRef = React.useRef(null);
    const previousListRef = React.useRef({ titleKey, season: selectedSeason });
    const restoredScrollRef = React.useRef(false);

    const saveScrollPosition = React.useCallback(() => {
        scrollMemoryRef.current = {
            titleKey,
            season: selectedSeason,
            top: videosContainerRef.current?.scrollTop ?? 0,
        };
    }, [scrollMemoryRef, titleKey, selectedSeason]);

    const attachVideosContainer = React.useCallback((container) => {
        videosContainerRef.current = container;
        if (!container) return;

        const saved = scrollMemoryRef.current;
        restoredScrollRef.current = saved?.titleKey === titleKey && saved.season === selectedSeason;
        if (restoredScrollRef.current) {
            container.scrollTop = saved.top;
            scrollMemoryRef.current = null;
        }
    }, [scrollMemoryRef, titleKey, selectedSeason]);

    // Keep restored positions and selected-video scrolling when changing seasons.
    React.useEffect(() => {
        const listChanged = previousListRef.current.titleKey !== titleKey || previousListRef.current.season !== selectedSeason;
        previousListRef.current = { titleKey, season: selectedSeason };
        if (!listChanged || restoredScrollRef.current) return;

        const hasSelectedVideo = videosForSeason.some((v) => v.id === selectedVideoId);
        if (!hasSelectedVideo && videosContainerRef.current) {
            videosContainerRef.current.scrollTo({ top: 0, behavior: 'smooth' });
        }
    }, [titleKey, selectedSeason, videosForSeason, selectedVideoId]);

    const [search, setSearch] = React.useState('');
    const searchInputOnChange = React.useCallback((event) => {
        setSearch(event.currentTarget.value);
    }, []);

    const onMarkVideoAsWatched = (video, watched) => {
        core.transport.dispatch({
            action: 'MetaDetails',
            args: {
                action: 'MarkVideoAsWatched',
                args: [video, !watched]
            }
        });
    };

    const onMarkSeasonAsWatched = (season, watched) => {
        core.transport.dispatch({
            action: 'MetaDetails',
            args: {
                action: 'MarkSeasonAsWatched',
                args: [season, !watched]
            }
        });
    };

    const onSeasonSearch = (value) => {
        if (value) {
            seasonOnSelect({
                type: 'select',
                value,
            });
        }
    };

    return (
        <div className={classnames(className, styles['videos-list-container'])}>
            {
                !metaItem || metaItem.content.type === 'Loading' ?
                    <React.Fragment>
                        <SeasonsBar.Placeholder className={styles['seasons-bar']} />
                        <SearchBar.Placeholder className={styles['search-bar']} title={t('SEARCH_VIDEOS')} />
                        <div className={styles['videos-scroll-container']}>
                            <Video.Placeholder />
                            <Video.Placeholder />
                            <Video.Placeholder />
                            <Video.Placeholder />
                            <Video.Placeholder />
                        </div>
                    </React.Fragment>
                    :
                    metaItem.content.type === 'Err' || videosForSeason.length === 0 ?
                        <div className={styles['message-container']}>
                            <EpisodePicker className={styles['episode-picker']} onSubmit={onSeasonSearch} />
                            <Image className={styles['image']} src={require('/assets/images/empty.png')} alt={' '} />
                            <div className={styles['label']}>{t('ERR_NO_VIDEOS_FOR_META')}</div>
                        </div>
                        :
                        <React.Fragment>
                            {
                                showNotificationsToggle && libraryItem ?
                                    <Toggle className={styles['notifications-toggle']} checked={!libraryItem.state.noNotif} onClick={toggleNotifications}>
                                        {t('DETAIL_RECEIVE_NOTIF_SERIES')}
                                    </Toggle>
                                    :
                                    null
                            }
                            {
                                seasons.length > 0 ?
                                    <SeasonsBar
                                        className={styles['seasons-bar']}
                                        season={selectedSeason}
                                        seasons={seasons}
                                        onSelect={seasonOnSelect}
                                    />
                                    :
                                    null
                            }
                            <SearchBar
                                className={styles['search-bar']}
                                title={t('SEARCH_VIDEOS')}
                                value={search}
                                onChange={searchInputOnChange}
                            />
                            <div ref={attachVideosContainer} className={styles['videos-container']}>
                                {
                                    videosForSeason
                                        .filter((video) => {
                                            return search.length === 0 ||
                                                (
                                                    (typeof video.title === 'string' && video.title.toLowerCase().includes(search.toLowerCase())) ||
                                                    (!isNaN(video.released.getTime()) && video.released.toLocaleString(profile.settings.interfaceLanguage, { year: '2-digit', month: 'short', day: 'numeric' }).toLowerCase().includes(search.toLowerCase()))
                                                );
                                        })
                                        .map((video, index) => {
                                            const isCurrent = libraryItem?.state?.video_id === video.id;
                                            const duration = Number(libraryItem?.state?.duration) || 0;
                                            const offset = Number(libraryItem?.state?.timeOffset) || 0;
                                            const calculatedProgress = isCurrent && duration > 0 && offset > 1
                                                ? Math.min(100, Math.max(0, Math.round((offset / duration) * 100)))
                                                : undefined;
                                            const progress = typeof video.progress === 'number' ? video.progress : calculatedProgress;
                                            const runtime = video.runtime || seriesRuntime;
                                            return (
                                                <Video
                                                    key={index}
                                                    id={video.id}
                                                    title={video.title}
                                                    thumbnail={video.thumbnail}
                                                    season={video.season}
                                                    episode={video.episode}
                                                    released={video.released}
                                                    upcoming={video.upcoming}
                                                    watched={video.watched}
                                                    progress={progress}
                                                    deepLinks={video.deepLinks}
                                                    scheduled={video.scheduled}
                                                    seasonWatched={seasonWatched}
                                                    selected={video.id === selectedVideoId}
                                                    nextUp={video.id === nextUpVideoId}
                                                    runtime={runtime}
                                                    onSelect={saveScrollPosition}
                                                    onMarkVideoAsWatched={onMarkVideoAsWatched}
                                                    onMarkSeasonAsWatched={onMarkSeasonAsWatched}
                                                    rowActions={<PluginSlot name={'videoRowActions'} meta={meta} video={video} />}
                                                    menuItems={(closeMenu, Option) => <PluginSlot name={'videoMenuItems'} meta={meta} video={video} closeMenu={closeMenu} Option={Option} />}
                                                />
                                            );
                                        })
                                }
                            </div>
                        </React.Fragment>
            }
        </div>
    );
};

VideosList.propTypes = {
    className: PropTypes.string,
    metaItem: PropTypes.object,
    libraryItem: PropTypes.object,
    season: PropTypes.number,
    selectedVideoId: PropTypes.string,
    seasonOnSelect: PropTypes.func,
    toggleNotifications: PropTypes.func,
    scrollMemoryRef: PropTypes.object.isRequired,
    titleKey: PropTypes.string.isRequired,
};

module.exports = VideosList;
