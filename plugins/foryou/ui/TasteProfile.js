// Copyright (C) 2017-2026 HomeBot Cinema
// The taste questions: a base profile for For You, filled in once and refined any time.

const React = require('react');
const PropTypes = require('prop-types');
const classnames = require('classnames');
const { api } = require('stremio/common/serverApi');
const state = require('./state');
const styles = require('./styles');

const LANGUAGE_NAMES = { en: 'English', hi: 'Hindi', ja: 'Japanese', ko: 'Korean', es: 'Spanish', fr: 'French', de: 'German', ta: 'Tamil', te: 'Telugu', ml: 'Malayalam' };

const SINGLE = {
    scope: ['Is this for you alone, or everyone who watches with you?', [['solo', 'Just me'], ['shared', 'Shared screen']]],
    evening: ['On a normal evening: a movie, or one more episode?', [['episode', 'One more episode'], ['movie', 'A movie'], ['mix', 'Depends']]],
    trending: ['How much should For You lean on what people are talking about?', [[0, 'Only my taste'], [0.1, 'A little (1 in 10)'], [0.2, 'Some (1 in 5)'], [0.33, 'A lot (1 in 3)']]],
    pace: ['Fast shows, or slow puzzle ones?', [['fast', 'Keep it moving'], ['either', 'Either'], ['slow', 'Slow burn is great']]],
    hindi: ['Hindi titles?', [['big', 'Only the biggest'], ['all', 'All of them'], ['none', 'None']]],
    docs: ['Documentaries: series or one-off films?', [['series', 'Series'], ['films', 'Films'], ['both', 'Both'], ['none', 'Neither']]],
};
const MANY = {
    languages: ['Which languages do you watch?', Object.entries(LANGUAGE_NAMES)],
    never: ['What do you not want to see? (romance is shown rarely, the rest never)', [['romance', 'Romance'], ['reality', 'Reality TV'], ['horror', 'Horror'], ['gore', 'Gore']]],
    horrorStyles: ['Which horror?', [['slow-dread', 'Slow dread'], ['monster', 'Monster / survival'], ['slasher', 'Slasher']]],
};

const Chips = ({ options, selected, onPick }) => (
    <div className={styles['chips']}>
        {options.map(([value, label]) => (
            <button
                key={value}
                type="button"
                className={classnames(styles['pill-btn'], { [styles['active']]: selected(value) })}
                aria-pressed={selected(value)}
                onClick={() => onPick(value)}
            >
                {label}
            </button>
        ))}
    </div>
);
Chips.propTypes = { options: PropTypes.array.isRequired, selected: PropTypes.func.isRequired, onPick: PropTypes.func.isRequired };

const Question = ({ text, children }) => (
    <fieldset className={styles['question']}>
        <legend>{text}</legend>
        {children}
    </fieldset>
);
Question.propTypes = { text: PropTypes.string.isRequired, children: PropTypes.node };

const TitlePicker = ({ titles, onChange }) => {
    const [query, setQuery] = React.useState('');
    const [results, setResults] = React.useState([]);

    React.useEffect(() => {
        if (query.trim().length < 2) {
            setResults([]);
            return undefined;
        }
        let alive = true;
        const timer = setTimeout(() => {
            api('GET', `/api/foryou/search?q=${encodeURIComponent(query.trim())}`)
                .then((res) => { if (alive) setResults(res.items || []); })
                .catch(() => null);
        }, 350);
        return () => { alive = false; clearTimeout(timer); };
    }, [query]);

    const add = (item) => {
        if (!titles.some((t) => t.id === item.id)) onChange([...titles, { id: item.id, type: item.type, name: item.name }]);
        setQuery('');
    };

    return (
        <div>
            <div className={styles['chips']}>
                {titles.map((t) => (
                    <button key={t.id} type="button" className={styles['pill-btn']} aria-label={`Remove ${t.name}`} onClick={() => onChange(titles.filter((x) => x.id !== t.id))}>
                        {t.name} ✕
                    </button>
                ))}
            </div>
            <input className={styles['text-input']} type="search" value={query} placeholder="Search a movie or series…" onChange={(e) => setQuery(e.target.value)} />
            {results.length ? (
                <div className={styles['chips']}>
                    {results.map((r) => (
                        <button key={r.id} type="button" className={styles['pill-btn']} onClick={() => add(r)}>
                            + {r.name}{r.year ? ` (${r.year})` : ''} · {r.type === 'series' ? 'series' : 'movie'}
                        </button>
                    ))}
                </div>
            ) : null}
        </div>
    );
};
TitlePicker.propTypes = { titles: PropTypes.array.isRequired, onChange: PropTypes.func.isRequired };

/** The saved profile, or a blank one with the server's defaults. */
const draftFrom = (res) => ({
    answers: { ...res.defaults, ...((res.base && res.base.answers) || {}) },
    lanes: {}, anchors: [], wants: [], quit: [], allow: [], people: [],
    ...(res.base ? { lanes: res.base.lanes, anchors: res.base.anchors, wants: res.base.wants, quit: res.base.quit, allow: res.base.allow, people: res.base.people } : {}),
});

const TasteProfile = ({ onClose }) => {
    const [meta, setMeta] = React.useState(null);
    const [draft, setDraft] = React.useState(null);
    const [error, setError] = React.useState('');
    const [saving, setSaving] = React.useState(false);
    const [person, setPerson] = React.useState('');
    const [role, setRole] = React.useState('actor');

    React.useEffect(() => {
        api('GET', '/api/foryou/base')
            .then((res) => { setMeta(res); setDraft(draftFrom(res)); })
            .catch((e) => setError(e.message || 'Could not load your taste profile'));
    }, []);

    React.useEffect(() => {
        const onKey = (e) => {
            if (e.key === 'Escape') {
                e.stopPropagation();
                onClose();
            }
        };
        window.addEventListener('keydown', onKey, true);
        return () => window.removeEventListener('keydown', onKey, true);
    }, [onClose]);

    const set = (key, value) => setDraft((d) => ({ ...d, [key]: value }));
    const answer = (key, value) => setDraft((d) => ({ ...d, answers: { ...d.answers, [key]: value } }));
    const toggle = (key, value) => {
        const list = draft.answers[key] || [];
        answer(key, list.includes(value) ? list.filter((v) => v !== value) : [...list, value]);
    };

    const addPerson = () => {
        const name = person.trim();
        if (!name || draft.people.some((p) => p.name.toLowerCase() === name.toLowerCase())) return;
        set('people', [...draft.people, { name, role }]);
        setPerson('');
    };

    const save = async () => {
        setSaving(true);
        setError('');
        try {
            await state.saveBase(draft);
            onClose();
        } catch (e) {
            setError(e.message || 'Could not save');
            setSaving(false);
        }
    };

    const single = (key) => (
        <Question text={SINGLE[key][0]}>
            <Chips options={SINGLE[key][1]} selected={(v) => draft.answers[key] === v} onPick={(v) => answer(key, v)} />
        </Question>
    );
    const many = (key) => (
        <Question text={MANY[key][0]}>
            <Chips options={MANY[key][1]} selected={(v) => (draft.answers[key] || []).includes(v)} onPick={(v) => toggle(key, v)} />
        </Question>
    );
    // the three levels a lane can have; a saved weight in between counts as the nearest
    const level = (id) => {
        const w = draft.lanes[id] || 0;
        return w >= 0.75 ? 1 : w > 0 ? 0.5 : 0;
    };
    const anyLane = !!draft && Object.values(draft.lanes).some((w) => w > 0);

    return (
        <div className={styles['modal-scrim']} onMouseDown={onClose}>
            <div className={styles['modal-panel']} role="dialog" aria-label="Your taste profile" onMouseDown={(e) => e.stopPropagation()}>
                <div className={styles['modal-head']}>
                    <h2>Your taste profile</h2>
                    <button type="button" className={styles['pill-btn']} onClick={onClose}>Cancel</button>
                </div>
                <div className={styles['row-sub']}>This anchors For You. Likes and watches only adjust it slowly; it changes a lot only when you edit it here.</div>

                {draft && meta ? (
                    <div>
                        {single('scope')}
                        <Question text="What do you love? Each one becomes a row.">
                            {meta.lanes.map((l) => (
                                <div key={l.id} className={styles['lane-line']}>
                                    <span>{l.label}</span>
                                    <Chips
                                        options={[[0, 'No'], [0.5, 'Like'], [1, 'Love']]}
                                        selected={(v) => level(l.id) === v}
                                        onPick={(v) => set('lanes', { ...draft.lanes, [l.id]: v })}
                                    />
                                </div>
                            ))}
                        </Question>
                        <Question text="Favourites: shows and films you would point to">
                            <TitlePicker titles={draft.anchors} onChange={(v) => set('anchors', v)} />
                        </Question>
                        <Question text="A show you quit partway, and why?">
                            <TitlePicker titles={draft.quit} onChange={(v) => set('quit', v)} />
                            <input className={styles['text-input']} type="text" maxLength={500} value={draft.answers.notes || ''} placeholder="Why? Anything else worth knowing" onChange={(e) => answer('notes', e.target.value)} />
                        </Question>
                        {single('evening')}
                        {single('pace')}
                        {single('trending')}
                        {many('languages')}
                        {single('hindi')}
                        {many('never')}
                        {many('horrorStyles')}
                        {single('docs')}
                        <Question text="Directors or actors you would watch anything from?">
                            <div className={styles['chips']}>
                                {draft.people.map((p) => (
                                    <button key={p.name} type="button" className={styles['pill-btn']} aria-label={`Remove ${p.name}`} onClick={() => set('people', draft.people.filter((x) => x.name !== p.name))}>
                                        {p.name} · {p.role} ✕
                                    </button>
                                ))}
                            </div>
                            <input
                                className={styles['text-input']}
                                type="text"
                                value={person}
                                placeholder="Name, then Add"
                                onChange={(e) => setPerson(e.target.value)}
                                onKeyDown={(e) => { if (e.key === 'Enter') addPerson(); }}
                            />
                            <div className={styles['chips']}>
                                <Chips options={[['actor', 'Actor'], ['director', 'Director']]} selected={(v) => role === v} onPick={setRole} />
                                <button type="button" className={styles['pill-btn']} onClick={addPerson} disabled={!person.trim()}>Add</button>
                            </div>
                        </Question>
                        <Question text="What do you want to watch?">
                            <TitlePicker titles={draft.wants} onChange={(v) => set('wants', v)} />
                        </Question>
                    </div>
                ) : null}

                {error ? <div className={styles['cold-notice']}>{error}</div> : null}
                <div className={styles['modal-head']}>
                    <div className={styles['row-sub']}>{draft && !anyLane ? 'Pick at least one thing you love.' : ''}</div>
                    <button type="button" className={classnames(styles['pill-btn'], styles['active'])} onClick={save} disabled={!anyLane || saving}>
                        {saving ? 'Saving…' : 'Save profile'}
                    </button>
                </div>
            </div>
        </div>
    );
};

TasteProfile.propTypes = { onClose: PropTypes.func.isRequired };

module.exports = TasteProfile;
