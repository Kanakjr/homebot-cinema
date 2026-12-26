// Copyright (C) 2017-2026 HomeBot Cinema
// Link in the Discover header pointing to #/torrents.

const React = require('react');
const PropTypes = require('prop-types');

const TorrentsDiscoverLink = ({ className }) => (
    <a className={className} href="#/torrents" title="Browse popular torrents and search full season packs">
        Torrents &amp; Packs
    </a>
);
TorrentsDiscoverLink.propTypes = { className: PropTypes.string };

module.exports = TorrentsDiscoverLink;
