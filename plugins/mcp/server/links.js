'use strict';
// Which household profile a login's assistant acts for, and what it may do there. A request from an assistant carries an
// email and no profile, and a PIN must never be typed into a chat: the link is made in Settings, on the profile itself.

const crypto = require('crypto');

const MIGRATIONS = [
    `CREATE TABLE mcp_links (email TEXT PRIMARY KEY, profile_id INTEGER NOT NULL, can_add INTEGER NOT NULL, can_download INTEGER NOT NULL,
        can_follow INTEGER NOT NULL, pin_mark TEXT NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER);
     CREATE TABLE mcp_actions (email TEXT NOT NULL, kind TEXT NOT NULL, at INTEGER NOT NULL);
     CREATE INDEX mcp_actions_by ON mcp_actions (email, kind, at);`,
    // seeing what the profile watches is opt-in, for links made before it too
    'ALTER TABLE mcp_links ADD COLUMN can_history INTEGER NOT NULL DEFAULT 0;',
];

const DAY = 24 * 3600 * 1000;

function createLinks({ raw, now = () => Date.now() }) {
    const getLink = raw.prepare('SELECT * FROM mcp_links WHERE email = ?');
    const getProfile = raw.prepare('SELECT id, name, is_kid, pin_hash FROM profiles WHERE id = ?');
    const put = raw.prepare(`INSERT INTO mcp_links (email, profile_id, can_add, can_download, can_follow, pin_mark, created_at, can_history) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(email) DO UPDATE SET profile_id = excluded.profile_id, can_add = excluded.can_add, can_download = excluded.can_download,
        can_follow = excluded.can_follow, pin_mark = excluded.pin_mark, created_at = excluded.created_at, can_history = excluded.can_history`);
    const del = raw.prepare('DELETE FROM mcp_links WHERE email = ?');
    const touch = raw.prepare('UPDATE mcp_links SET last_used_at = ? WHERE email = ?');
    const countActions = raw.prepare('SELECT COUNT(*) n FROM mcp_actions WHERE email = ? AND kind = ? AND at > ?');
    const addAction = raw.prepare('INSERT INTO mcp_actions (email, kind, at) VALUES (?, ?, ?)');
    const pruneActions = raw.prepare('DELETE FROM mcp_actions WHERE at < ?');

    // setting, changing or removing the profile's PIN changes this, which ends the link
    const pinMark = (profile) => crypto.createHash('sha256').update(String(profile.pin_hash || '')).digest('hex');

    return {
        /** { profile, canAdd, canDownload, canFollow, canHistory, lastUsedAt } or null */
        get(email) {
            const row = getLink.get(email);
            if (!row) return null;
            const profile = getProfile.get(row.profile_id);
            if (!profile || pinMark(profile) !== row.pin_mark) return null;
            return {
                profile: { id: profile.id, name: profile.name, isKid: !!profile.is_kid },
                canAdd: !!row.can_add, canDownload: !!row.can_download, canFollow: !!row.can_follow, canHistory: !!row.can_history, lastUsedAt: row.last_used_at,
            };
        },
        set(email, profileId, { canAdd, canDownload, canFollow, canHistory }) {
            const profile = getProfile.get(profileId);
            put.run(email, profileId, canAdd ? 1 : 0, canDownload ? 1 : 0, canFollow ? 1 : 0, pinMark(profile), now(), canHistory ? 1 : 0);
        },
        remove: (email) => del.run(email).changes > 0,
        used: (email) => { touch.run(now(), email); },
        /** true when this login may do one more of `kind` today */
        underDailyLimit: (email, kind, limit) => countActions.get(email, kind, now() - DAY).n < limit,
        count(email, kind) {
            pruneActions.run(now() - 2 * DAY);
            addAction.run(email, kind, now());
        },
    };
}

module.exports = { MIGRATIONS, createLinks };
