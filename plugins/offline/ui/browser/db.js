// Copyright (C) 2017-2026 HomeBot Cinema
// Plugin "offline", in a web browser: the download list and small files (posters, subtitles) in IndexedDB. The videos
// themselves are in the origin private file system (worker.js). IndexedDB because every tab shares it safely.

const NAME = 'cinema-offline';
let opening = null;

function open() {
    if (!opening) {
        opening = new Promise((resolve, reject) => {
            const req = indexedDB.open(NAME, 1);
            req.onupgradeneeded = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains('items')) db.createObjectStore('items', { keyPath: 'id' });
                if (!db.objectStoreNames.contains('blobs')) db.createObjectStore('blobs');
            };
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => { opening = null; reject(req.error); };
        });
    }
    return opening;
}

async function run(store, mode, fn) {
    const db = await open();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(store, mode);
        const req = fn(tx.objectStore(store));
        tx.oncomplete = () => resolve(req ? req.result : undefined);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
    });
}

const items = {
    all: () => run('items', 'readonly', (s) => s.getAll()),
    put: (item) => run('items', 'readwrite', (s) => s.put(item)),
    del: (id) => run('items', 'readwrite', (s) => s.delete(id)),
};

const blobs = {
    get: (key) => run('blobs', 'readonly', (s) => s.get(key)),
    put: (key, value) => run('blobs', 'readwrite', (s) => s.put(value, key)),
    /** Delete every key starting with `prefix`. */
    delPrefix: (prefix) => run('blobs', 'readwrite', (s) => s.delete(IDBKeyRange.bound(prefix, `${prefix}￿`))),
};

module.exports = { items, blobs };
