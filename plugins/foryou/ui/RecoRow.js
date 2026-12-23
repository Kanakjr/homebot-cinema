// Copyright (C) 2017-2026 HomeBot Cinema
// Horizontal scrolling Netflix-style recommendation rail.

const React = require('react');
const PropTypes = require('prop-types');
const RecoCard = require('./RecoCard');
const styles = require('./styles');

const Arrow = ({ dir }) => (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d={dir === 'left' ? 'M15 5l-7 7 7 7' : 'M9 5l7 7-7 7'} />
    </svg>
);
Arrow.propTypes = { dir: PropTypes.oneOf(['left', 'right']).isRequired };

const RecoRow = React.memo(({ row, onFeedback, seeAllHref, seeAllLabel, badge }) => {
    const railRef = React.useRef(null);

    const scroll = (dir) => {
        const el = railRef.current;
        if (!el) return;
        const step = Math.max(280, Math.round(el.clientWidth * 0.8));
        el.scrollBy({ left: dir * step, behavior: 'smooth' });
    };

    if (!row || !Array.isArray(row.items) || row.items.length === 0) return null;

    return (
        <section id={`foryou-row-${row.id}`} className={styles['row-block']} aria-label={row.title}>
            <div className={styles['row-head']}>
                <div className={styles['row-head-text']}>
                    <div className={styles['row-title']}>{row.title}</div>
                    {badge ? <span className={styles['kid-pill']}>{badge}</span> : null}
                    {row.subtitle ? <div className={styles['row-sub']}>{row.subtitle}</div> : null}
                </div>
                <div className={styles['row-scroll-btns']}>
                    {seeAllHref ? (
                        <a className={styles['see-all-link']} href={seeAllHref}>
                            {seeAllLabel || 'See all →'}
                        </a>
                    ) : null}
                    <button type="button" className={styles['scroll-btn']} aria-label={`Scroll ${row.title} left`} onClick={() => scroll(-1)}>
                        <Arrow dir="left" />
                    </button>
                    <button type="button" className={styles['scroll-btn']} aria-label={`Scroll ${row.title} right`} onClick={() => scroll(1)}>
                        <Arrow dir="right" />
                    </button>
                </div>
            </div>
            <div ref={railRef} className={styles['rail']}>
                {row.items.map((item) => (
                    <RecoCard key={item.id} item={item} onFeedback={onFeedback} />
                ))}
            </div>
        </section>
    );
});

RecoRow.displayName = 'RecoRow';

RecoRow.propTypes = {
    row: PropTypes.shape({
        id: PropTypes.string.isRequired,
        title: PropTypes.string.isRequired,
        subtitle: PropTypes.string,
        items: PropTypes.array.isRequired,
    }).isRequired,
    onFeedback: PropTypes.func,
    seeAllHref: PropTypes.string,
    seeAllLabel: PropTypes.string,
    badge: PropTypes.string,
};

module.exports = RecoRow;
