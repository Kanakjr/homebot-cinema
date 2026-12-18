'use strict';
// Quality profiles in SQLite. Built-ins are seeded once (and re-addable via reset); custom ones are free-form.
// Two household defaults: one for downloads (Save, Sentinel, offline) and one for playback (stream list order,
// one-click Play), so playing can prefer 4K without every automatic download becoming a 4K file.

const { BUILTIN, DEFAULT_KEY, PLAY_DEFAULT_KEY, normalizeProfile } = require('./quality');

const DOWNLOAD_SETTING = 'default_quality_profile';
const PLAY_SETTING = 'default_play_quality_profile';

const fail = (status, message) => Object.assign(new Error(message), { status });

class QualityStore {
    constructor(db) {
        this.db = db;
        this.raw = db.raw;
        this.seed();
    }

    seed() {
        const now = new Date().toISOString();
        const insert = this.raw.prepare('INSERT OR IGNORE INTO quality_profiles (key, name, builtin, config_json, sort, created_at) VALUES (?, ?, 1, ?, ?, ?)');
        BUILTIN.forEach((b, i) => insert.run(b.key, b.config.name, JSON.stringify(normalizeProfile(b.config)), i, now));
        // only when missing: an install that already has a setting keeps it (the playback one is new, so existing
        // installs get the 4K-first playback default once, and an admin's later choice is never overwritten)
        for (const [setting, key] of [[DOWNLOAD_SETTING, DEFAULT_KEY], [PLAY_SETTING, PLAY_DEFAULT_KEY]]) {
            if (this.raw.prepare('SELECT 1 FROM settings WHERE key = ?').get(setting)) continue;
            const def = this.builtinId(key);
            if (def) this.raw.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(setting, String(def));
        }
    }

    builtinId(key) {
        const row = this.raw.prepare('SELECT id FROM quality_profiles WHERE key = ?').get(key);
        return row ? row.id : null;
    }

    settingId(setting) {
        const row = this.raw.prepare('SELECT value FROM settings WHERE key = ?').get(setting);
        return row ? Number(row.value) : null;
    }

    defaultId() { return this.settingId(DOWNLOAD_SETTING); }

    playDefaultId() { return this.settingId(PLAY_SETTING); }

    shape(r) {
        return {
            id: r.id, key: r.key, name: r.name, builtin: !!r.builtin,
            isDefault: r.id === this.defaultId(), isPlayDefault: r.id === this.playDefaultId(),
            config: JSON.parse(r.config_json),
        };
    }

    list() {
        return this.raw.prepare('SELECT * FROM quality_profiles ORDER BY builtin DESC, sort, id').all().map((r) => this.shape(r));
    }

    get(id) {
        const r = this.raw.prepare('SELECT * FROM quality_profiles WHERE id = ?').get(Number(id));
        return r ? this.shape(r) : null;
    }

    getDefault() {
        return this.get(this.defaultId()) || this.get(this.raw.prepare('SELECT id FROM quality_profiles ORDER BY id LIMIT 1').get().id);
    }

    /** The profile for an id, or the default when the id is missing / deleted. */
    resolve(id) {
        return (id !== null && id !== undefined && this.get(id)) || this.getDefault();
    }

    /** The profile that picks what to play (falls back to the download default if the setting points nowhere). */
    getPlayDefault() {
        return this.get(this.playDefaultId()) || this.get(this.builtinId(PLAY_DEFAULT_KEY)) || this.getDefault();
    }

    create(body) {
        const cfg = normalizeProfile(body);
        if (this.raw.prepare('SELECT COUNT(*) c FROM quality_profiles').get().c >= 30) throw fail(409, 'Too many profiles');
        const row = this.raw.prepare('INSERT INTO quality_profiles (key, name, builtin, config_json, sort, created_at) VALUES (NULL, ?, 0, ?, 100, ?) RETURNING *')
            .get(cfg.name, JSON.stringify(cfg), new Date().toISOString());
        return this.shape(row);
    }

    update(id, body) {
        if (!this.get(id)) throw fail(404, 'not_found');
        const cfg = normalizeProfile(body);
        this.raw.prepare('UPDATE quality_profiles SET name = ?, config_json = ? WHERE id = ?').run(cfg.name, JSON.stringify(cfg), Number(id));
        return this.get(id);
    }

    remove(id) {
        const p = this.get(id);
        if (!p) throw fail(404, 'not_found');
        if (p.builtin) throw fail(409, 'Built-in profiles cannot be deleted (you can edit or reset them)');
        if (p.isDefault) this.setDefault(this.builtinId(DEFAULT_KEY));
        if (p.isPlayDefault) this.setPlayDefault(this.builtinId(PLAY_DEFAULT_KEY));
        this.raw.prepare('DELETE FROM quality_profiles WHERE id = ?').run(Number(id));
    }

    reset(id) {
        const p = this.get(id);
        if (!p) throw fail(404, 'not_found');
        const b = BUILTIN.find((x) => x.key === p.key);
        if (!b) throw fail(409, 'Only built-in profiles can be reset');
        this.raw.prepare('UPDATE quality_profiles SET name = ?, config_json = ? WHERE id = ?').run(b.config.name, JSON.stringify(normalizeProfile(b.config)), Number(id));
        return this.get(id);
    }

    setDefault(id) { this.setSetting(DOWNLOAD_SETTING, id); }

    setPlayDefault(id) { this.setSetting(PLAY_SETTING, id); }

    setSetting(setting, id) {
        if (!this.get(id)) throw fail(404, 'not_found');
        this.raw.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(setting, String(Number(id)));
    }
}

module.exports = { QualityStore };
