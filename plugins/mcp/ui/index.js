// Plugin "mcp" (UI): Settings > AI assistants.

const React = require('react');

module.exports = {
    settingsSections: [{ id: 'mcp', label: 'AI assistants', Component: React.lazy(() => import('./Settings')) }],
};
