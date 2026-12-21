// The app's start: the library this browser remembers is combined with the server's copy, newest copy of each title first.

const T = (day) => `2026-12-${String(day).padStart(2, '0')}T10:00:00Z`;
const item = (id, day, extra = {}) => ({ _id: id, name: id, type: 'movie', removed: false, temp: false, _mtime: T(day), state: {}, ...extra });
const bucket = (...items) => ({ uid: null, items: Object.fromEntries(items.map((i) => [i._id, i])) });

class FakeStorage {
    constructor() { this.map = new Map(); }
    getItem(k) { return this.map.has(k) ? this.map.get(k) : null; }
    setItem(k, v) { this.map.set(k, String(v)); }
    removeItem(k) { this.map.delete(k); }
}

const saved = {};
const start = async (local, remote) => {
    const localStorage = new FakeStorage();
    for (const [key, value] of Object.entries(local)) if (value) localStorage.setItem(`${key}:p7`, JSON.stringify(value));
    global.Storage = FakeStorage;
    global.window = { location: { origin: 'http://localhost', protocol: 'http:' }, localStorage, sessionStorage: new FakeStorage(), addEventListener: () => {} };
    global.document = { addEventListener: () => {}, documentElement: { style: { setProperty: () => {}, removeProperty: () => {} }, dataset: {} }, cookie: '' };
    global.fetch = async (url) => ({ ok: true, json: async () => (url.startsWith('/api/sync/library') ? remote : []) });
    jest.resetModules();
    jest.doMock('../src/common/theme', () => ({ applyTheme: () => {} }));
    await require('../src/common/ssoManager').initSSOManager({ me: { email: 'a@example.com', isAdmin: false }, profile: { id: 7, name: 'A' } });
    // through the app's own (profile-scoped) storage, the way the core reads it
    return { library: JSON.parse(localStorage.getItem('library')), library_recent: JSON.parse(localStorage.getItem('library_recent')) };
};

describe('library at app start', () => {
    beforeAll(() => {
        for (const k of ['Storage', 'window', 'document', 'fetch']) saved[k] = global[k];
        jest.spyOn(console, 'info').mockImplementation(() => {});
    });
    afterAll(() => {
        for (const k of Object.keys(saved)) global[k] = saved[k];
        jest.restoreAllMocks();
    });

    it('takes the server copy of a title when it is newer than the one in this browser', async () => {
        const out = await start(
            { library_recent: bucket(item('tt1', 1, { removed: true }), item('tt2', 9, { name: 'here' })) },
            { library: null, library_recent: bucket(item('tt1', 5), item('tt2', 2, { name: 'server' }), item('tt3', 3)) },
        );
        expect(out.library_recent.items.tt1.removed).toBe(false); // added again on another device
        expect(out.library_recent.items.tt2.name).toBe('here'); // newer here: kept
        expect(out.library_recent.items.tt3.name).toBe('tt3'); // only on the server
    });

    it('works on a new browser, and on a new profile with nothing anywhere', async () => {
        const fresh = await start({}, { library: bucket(item('tt1', 1)), library_recent: bucket(item('tt2', 2)) });
        expect(Object.keys(fresh.library.items)).toEqual(['tt1']);
        expect(Object.keys(fresh.library_recent.items)).toEqual(['tt2']);
        const empty = await start({}, { library: null, library_recent: null });
        expect(empty).toEqual({ library: { uid: null, items: {} }, library_recent: { uid: null, items: {} } });
    });
});
