// Copyright (C) 2017-2026 HomeBot Cinema
// #/torrents -> Popular/Trending by swarm activity and multi-indexer search/season packs.

const React = require('react');
const { MainNavBars } = require('stremio/components');
const TorrentsPage = require('./TorrentsPage');
const styles = require('./styles');

const TorrentsRoute = () => (
    <MainNavBars className={styles['route']} route={'discover'}>
        <TorrentsPage />
    </MainNavBars>
);

module.exports = TorrentsRoute;
