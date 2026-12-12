// Tiny IndexedDB wrapper. Everything the app keeps on the phone lives here.
//   kv        settings, tokens, user, cached library list
//   items     expanded library items (book details, tracks, chapters)
//   progress  local progress per library item
//   sessions  listening sessions (the listening log), synced to the server
//   downloads per-book download state
//   chunks    audio file pieces for offline books  (key: [itemId, ino, index])
//   covers    cover image blobs for offline books

const DB_NAME = 'abs-client';
const DB_VERSION = 1;
let dbPromise;

function open() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore('kv');
      db.createObjectStore('items', { keyPath: 'id' });
      db.createObjectStore('progress', { keyPath: 'libraryItemId' });
      const s = db.createObjectStore('sessions', { keyPath: 'id' });
      s.createIndex('updatedAt', 'updatedAt');
      db.createObjectStore('downloads', { keyPath: 'itemId' });
      db.createObjectStore('chunks');
      db.createObjectStore('covers');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function wrap(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function store(name, mode = 'readonly') {
  const db = await open();
  return db.transaction(name, mode).objectStore(name);
}

export async function get(name, key) {
  return wrap((await store(name)).get(key));
}
export async function put(name, value, key) {
  return wrap((await store(name, 'readwrite')).put(value, key));
}
export async function del(name, key) {
  return wrap((await store(name, 'readwrite')).delete(key));
}
export async function all(name) {
  return wrap((await store(name)).getAll());
}
export async function clear(name) {
  return wrap((await store(name, 'readwrite')).clear());
}
export async function keysInRange(name, range) {
  return wrap((await store(name)).getAllKeys(range));
}
export async function delRange(name, range) {
  return wrap((await store(name, 'readwrite')).delete(range));
}

export const kv = {
  get: (k) => get('kv', k),
  set: (k, v) => put('kv', v, k),
  del: (k) => del('kv', k),
};
