// Copyright (C) 2017-2026 HomeBot Cinema
// Shown in place of the loading logo when the app cannot start. Renders before any profile, theme or core exists.

const React = require('react');
const PropTypes = require('prop-types');
const { useTranslation } = require('react-i18next');
const { BrandLockup } = require('stremio/components/BrandMark');
const { SIGN_IN } = require('stremio/common/bootError');
const styles = require('./styles');

const BootErrorScreen = ({ kind }) => {
    const { t } = useTranslation();
    const buttonRef = React.useRef(null);
    const signIn = kind === SIGN_IN;

    // the only control: focused so a TV remote or keyboard can press it at once
    React.useEffect(() => {
        buttonRef.current.focus();
    }, []);

    return (
        <main className={styles['boot-error']}>
            <BrandLockup size={44} />
            <div className={styles['message']} role={'alert'}>
                <h1 className={styles['title']}>{t(signIn ? 'HOMEBOT_SIGN_IN_AGAIN_TITLE' : 'HOMEBOT_UNREACHABLE_TITLE')}</h1>
                <p className={styles['text']}>{t(signIn ? 'HOMEBOT_SIGN_IN_AGAIN_TEXT' : 'HOMEBOT_UNREACHABLE_TEXT')}</p>
            </div>
            {/* a full page load, so the gateway sees the navigation and can show its sign-in page. Only on a press: no loops */}
            <button ref={buttonRef} type={'button'} className={styles['action']} onClick={() => window.location.reload()}>
                {t(signIn ? 'HOMEBOT_SIGN_IN_AGAIN_BUTTON' : 'HOMEBOT_RETRY')}
            </button>
        </main>
    );
};

BootErrorScreen.propTypes = {
    kind: PropTypes.string.isRequired
};

module.exports = BootErrorScreen;
