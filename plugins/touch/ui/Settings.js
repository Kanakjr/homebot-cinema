// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "touch": Settings > Touch mode (slot settingsSections).

const React = require('react');
const { MultiselectMenu } = require('stremio/components');
const { Section, Option } = require('stremio/routes/Settings/components');
const { loadTouchPref, saveTouchPref, resolveTouchMode } = require('./detect');
const styles = require('./Settings.less');

const OPTIONS = [
    { value: 'auto', label: 'Auto (iPad app & touch screens)' },
    { value: 'on', label: 'On' },
    { value: 'off', label: 'Off' },
];

const Settings = React.forwardRef((_props, ref) => {
    const [pref, setPref] = React.useState(loadTouchPref);
    const active = resolveTouchMode(pref);

    const onSelect = (value) => {
        setPref(saveTouchPref(value));
    };

    return (
        <Section ref={ref} label={'Touch mode'}>
            <Option label={'Touch interface'}>
                <MultiselectMenu
                    className={'multiselect'}
                    options={OPTIONS}
                    value={pref}
                    onSelect={onSelect}
                />
            </Option>
            <div className={styles['hint']}>
                {active
                    ? 'Touch mode is active: larger tap targets, safe-area padding, long-press menus, and player gestures.'
                    : 'Touch mode is off. Desktop browsers and the Mac app keep their standard layout.'}
            </div>
        </Section>
    );
});

Settings.displayName = 'TouchSettings';

module.exports = Settings;
