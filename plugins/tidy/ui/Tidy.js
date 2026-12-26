// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "tidy": Admin > Tidy up (slot adminTabs). Check, look at every new name, choose, apply; undo for 30 days.

const React = require('react');
const PropTypes = require('prop-types');
const { api } = require('stremio/common/serverApi');
const { confirmDialog } = require('stremio/common/dialogs');
const { reasonText, errorText, below, unitSummary, plural } = require('./tidyText');
const styles = require('./Tidy.less');

const Tidy = ({ onError }) => {
    const [plan, setPlan] = React.useState(null);
    const [chosen, setChosen] = React.useState(() => new Set());
    const [runs, setRuns] = React.useState([]);
    const [busy, setBusy] = React.useState('');
    const [note, setNote] = React.useState('');

    const loadRuns = React.useCallback(() => api('GET', '/api/tidy/runs').then((d) => setRuns(d.runs)).catch((e) => onError(errorText(e.message))), [onError]);
    React.useEffect(() => { loadRuns(); }, [loadRuns]);

    const act = async (label, fn) => {
        onError('');
        setNote('');
        setBusy(label);
        try {
            await fn();
        } catch (e) {
            onError(errorText(e.message));
        }
        setBusy('');
        loadRuns();
    };
    const loadPlan = async () => {
        const p = await api('GET', '/api/tidy/plan');
        setPlan(p);
        setChosen(new Set(p.units.map((u) => u.id)));
    };
    const check = () => act('check', loadPlan);
    const apply = async () => {
        const ok = await confirmDialog({
            title: `Tidy ${plural(chosen.size, 'folder')}?`,
            message: 'Files are renamed and moved as shown. Junk files go to a hidden trash folder and are deleted after 30 days. You can undo until then.',
            confirmLabel: 'Tidy up',
        });
        if (!ok) return;
        act('apply', async () => {
            const r = await api('POST', '/api/tidy/apply', { units: [...chosen] });
            const failed = r.failed.map((f) => (f.name ? `${f.name}: ${errorText(f.error)}` : errorText(f.error)));
            if (failed.length) onError(failed.join(' '));
            setNote(`Tidied ${plural(r.titles, 'folder')} (${plural(r.moved, 'file')}).`);
            await loadPlan();
        });
    };
    const undo = (run) => act('undo', async () => {
        const r = await api('POST', `/api/tidy/runs/${run.id}/undo`);
        setNote(`Put back ${plural(r.restored, 'file')}.${r.missing ? ` ${plural(r.missing, 'file')} no longer there.` : ''}`);
        setPlan(null);
    });
    const toggle = (id) => setChosen((prev) => {
        const next = new Set(prev);
        if (!next.delete(id)) next.add(id);
        return next;
    });

    return (
        <div className={styles['tidy']}>
            <div className={styles['muted']}>Gives the videos in your library clear names and one folder per title, and clears out junk files. Nothing changes until you choose Tidy up.</div>
            <div className={styles['actions']}>
                <button type="button" className={styles['btn']} disabled={!!busy} onClick={check}>{busy === 'check' ? 'Checking…' : plan ? 'Check again' : 'Check library'}</button>
                {plan && plan.units.length ? (
                    <button type="button" className={styles['btn-main']} disabled={!!busy || !chosen.size} onClick={apply}>{busy === 'apply' ? 'Tidying…' : `Tidy up ${plural(chosen.size, 'folder')}`}</button>
                ) : null}
            </div>
            {note ? <div className={styles['note']} role="status">{note}</div> : null}
            {plan && !plan.units.length ? <div className={styles['muted']}>{plan.skipped.length ? 'Nothing can be tidied right now.' : 'Everything is already tidy.'}</div> : null}
            {plan ? plan.units.map((u) => (
                <div key={u.id} className={styles['card']}>
                    <label className={styles['head']}>
                        <input type="checkbox" checked={chosen.has(u.id)} disabled={!!busy} onChange={() => toggle(u.id)} />
                        <span className={styles['names']}>
                            <span className={styles['title']}>{u.titles.join(', ')}</span>
                            <span className={styles['muted']}>{u.name}</span>
                            <span>{unitSummary(u)}</span>
                        </span>
                    </label>
                    <details>
                        <summary>Show every file</summary>
                        <ul className={styles['files']}>
                            {u.moves.map((m) => (
                                <li key={m.from}>
                                    <span className={styles['muted']}>{below(u.root, m.from)}</span>
                                    <span className={m.kind === 'junk' ? styles['junk'] : styles['new']}>→ {m.kind === 'junk' ? 'Trash' : below(u.root, m.to)}</span>
                                </li>
                            ))}
                            {u.left.map((f) => <li key={f}><span className={styles['muted']}>{below(u.root, f)}</span><span>Left in place</span></li>)}
                        </ul>
                    </details>
                </div>
            )) : null}
            {plan && plan.skipped.length ? (
                <>
                    <h2 className={styles['section']}>Left alone</h2>
                    {plan.skipped.map((s) => (
                        <div key={`${s.root}/${s.name}`} className={styles['card']}>
                            <span className={styles['title']}>{s.name}</span>
                            <span className={styles['muted']}>{reasonText(s.reason)}</span>
                        </div>
                    ))}
                </>
            ) : null}
            {runs.length ? (
                <>
                    <h2 className={styles['section']}>Earlier runs</h2>
                    {runs.map((r) => (
                        <div key={r.id} className={styles['run']}>
                            <span>{new Date(r.at).toLocaleString()} · {plural(r.moved, 'file')} moved · {r.junk} cleared{r.undone ? ' · undone' : ''}</span>
                            {r.canUndo ? <button type="button" className={styles['btn']} disabled={!!busy} onClick={() => undo(r)}>Undo</button> : null}
                        </div>
                    ))}
                </>
            ) : null}
        </div>
    );
};
Tidy.propTypes = { onError: PropTypes.func.isRequired };

module.exports = Tidy;
