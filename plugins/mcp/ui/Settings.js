// Plugin "mcp": Settings > AI assistants. Links this login to the profile in use and says what an assistant may do.

const React = require('react');
const { Toggle, Button } = require('stremio/components');
const { Section, Option } = require('stremio/routes/Settings/components');
const { api } = require('stremio/common/serverApi');
const profileManager = require('stremio/common/profileManager');
const styles = require('./Settings.less');

const call = (method, body) => api(method, '/api/mcp/link', body, profileManager.profileHeaders());

const Settings = React.forwardRef((_props, ref) => {
    const [state, setState] = React.useState(null);
    const [error, setError] = React.useState('');

    const run = React.useCallback((method, body) => {
        setError('');
        return call(method, body)
            .then((next) => (method === 'DELETE' ? call('GET').then(setState) : setState(next)))
            .catch(() => setError('That did not work. Reload the page and try again.'));
    }, []);
    React.useEffect(() => { run('GET'); }, [run]);

    const link = state && state.link;
    const here = !!(link && link.here);
    const save = (patch) => run('PUT', { canAdd: link ? link.canAdd : true, canDownload: here && link.canDownload, canFollow: here && link.canFollow, canHistory: here && link.canHistory, ...patch });
    const toggle = (label, key) => (
        <Option label={label}>
            <Toggle className={'toggle'} checked={!!link[key]} onClick={() => save({ [key]: !link[key] })} />
        </Option>
    );

    return (
        <Section ref={ref} label={'AI assistants'}>
            <div className={styles['hint']}>
                Connect Claude, Gemini or another assistant to search titles, talk about them and save them. What it looks up,
                including titles saved in the linked profile and, if you switch it on, what you watch, is sent to that
                assistant&apos;s company as part of your chat.
            </div>
            {state && state.url ? <div className={styles['hint']}>Connector address: <span className={styles['url']}>{state.url}</span></div> : null}
            {error ? <div className={styles['hint']}>{error}</div> : null}
            {state ? (
                <Option label={here ? 'Linked to this profile' : link ? `Linked to ${link.profileName}` : 'Not linked'}>
                    <Button className={styles['button']} onClick={() => (here ? run('DELETE') : run('PUT', {}))}>
                        {here ? 'Unlink' : 'Link this profile'}
                    </Button>
                </Option>
            ) : null}
            {here ? toggle('Let it save titles', 'canAdd') : null}
            {here ? toggle('Let it see what you watch (continue watching, upcoming, history)', 'canHistory') : null}
            {here && !state.isKid ? toggle('Let it download to the server', 'canDownload') : null}
            {here && state.mayFollow ? toggle('Let it follow shows (downloads new episodes)', 'canFollow') : null}
        </Section>
    );
});

Settings.displayName = 'McpSettings';

module.exports = Settings;
