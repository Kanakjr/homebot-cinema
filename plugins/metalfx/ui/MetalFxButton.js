// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "metalfx": button in the player's control bar (slot playerControls). Shows on/off and opens the panel.

const React = require('react');
const PropTypes = require('prop-types');
const classnames = require('classnames');
const { Button } = require('stremio/components');
const { useMetalFx } = require('./useMetalFx');
const { upscalerButton } = require('./logic');
const styles = require('./MetalFxButton.less');

const MetalFxButton = ({ stream }) => {
    const { isNativeMac, active, toggleMenu, streamAnalysis } = useMetalFx(stream);

    if (!isNativeMac) return null;

    const { on, title } = upscalerButton(active, streamAnalysis);

    return (
        <Button
            className={classnames(styles['upscaler-button'], { [styles['on']]: on })}
            data-metalfx-btn
            title={title}
            aria-label={title}
            tabIndex={-1}
            onClick={toggleMenu}
        >
            <svg className={styles['icon']} viewBox={'0 0 24 24'} fill={'none'} stroke={'currentColor'} strokeWidth={1.8} strokeLinecap={'round'} strokeLinejoin={'round'} aria-hidden={'true'}>
                <path d={'M10 4.5l1.9 5.1L17 11.5l-5.1 1.9L10 18.5l-1.9-5.1L3 11.5l5.1-1.9zM18 3v5M15.5 5.5h5M18.5 16v4M16.5 18h4'} />
            </svg>
            <span className={styles['dot']} />
        </Button>
    );
};

MetalFxButton.propTypes = {
    stream: PropTypes.object,
};

module.exports = MetalFxButton;
