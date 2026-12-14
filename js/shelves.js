// Libraries, series, collections, playlists and the wish list.
// Everything is read from and written to the Audiobookshelf server so it shows
// up in the web client too, and cached on the phone for offline viewing.

import { kv } from './db.js';
import { api, getAuth } from './api.js';

// ---------- small helpers ----------
const cacheKey = (kind, libId) => `shelf:${kind}:${libId}`;

async function cached(kind, libId, fetcher) {
  const key = cacheKey(kind, libId);
  if (navigator.onLine) {
    try {
      const fresh = await fetcher();
      await kv.set(key, fresh);
      return fresh;
    } catch (e) { console.warn(kind, e); }
  }
  return (await kv.get(key)) || [];
}

// Trim a library item down to what the lists need.
export function slim(li) {
  const md = li.media?.metadata || {};
  return {
    id: li.id,
    title: md.title || '(untitled)',
    author: md.authorName || (md.authors || []).map((a) => a.name).join(', '),
    duration: li.media?.duration || 0,
  };
}

// ---------- user / libraries ----------
export async function me() {
  if (navigator.onLine) {
    try {
      const u = await api('/api/me');
      const slimMe = { id: u.id, username: u.username, type: u.type, permissions: u.permissions || {} };
      await kv.set('me', slimMe);
      return slimMe;
    } catch {}
  }
  return (await kv.get('me')) || { permissions: {} };
}

export async function canEditCollections() {
  const u = await me();
  return u.type === 'root' || u.type === 'admin' || !!u.permissions?.update;
}

export async function libraries() {
  if (navigator.onLine) {
    try {
      const r = await api('/api/libraries');
      const libs = (r.libraries || r).map((l) => ({ id: l.id, name: l.name, mediaType: l.mediaType }));
      await kv.set('libraries', libs);
      return libs;
    } catch {}
  }
  return (await kv.get('libraries')) || [];
}

// ---------- series ----------
export async function series(libId) {
  return cached('series', libId, async () => {
    const out = [];
    for (let page = 0; ; page++) {
      const r = await api(`/api/libraries/${libId}/series?limit=100&page=${page}&sort=name`);
      for (const s of r.results || []) {
        out.push({
          id: s.id,
          name: s.name,
          books: (s.books || []).map(slim), // already in series order
        });
      }
      if (!r.results?.length || out.length >= (r.total || 0)) break;
    }
    return out;
  });
}

// ---------- collections (shared with everyone who can see the library) ----------
export async function collections(libId) {
  return cached('collections', libId, async () => {
    const r = await api(`/api/libraries/${libId}/collections`);
    return (r.results || []).map((c) => ({ id: c.id, name: c.name, description: c.description || '', books: (c.books || []).map(slim) }));
  });
}
export const createCollection = (libId, name, bookIds = []) =>
  api('/api/collections', { method: 'POST', body: { libraryId: libId, name, books: bookIds } });
export const renameCollection = (id, name) => api(`/api/collections/${id}`, { method: 'PATCH', body: { name } });
export const deleteCollection = (id) => api(`/api/collections/${id}`, { method: 'DELETE' });
export const addToCollection = (id, itemId) => api(`/api/collections/${id}/book`, { method: 'POST', body: { id: itemId } });
export const removeFromCollection = (id, itemId) => api(`/api/collections/${id}/book/${itemId}`, { method: 'DELETE' });

// ---------- playlists (private to you) ----------
export const WISHLIST_NAME = 'Wish list (Audiobook Client)';

export async function playlists(libId) {
  return cached('playlists', libId, async () => {
    const r = await api(`/api/libraries/${libId}/playlists`);
    return (r.results || [])
      .filter((p) => p.name !== WISHLIST_NAME)
      .map((p) => ({
        id: p.id,
        name: p.name,
        books: (p.items || []).filter((i) => i.libraryItem && !i.episodeId).map((i) => slim(i.libraryItem)),
      }));
  });
}
export const createPlaylist = (libId, name, itemIds = []) =>
  api('/api/playlists', { method: 'POST', body: { libraryId: libId, name, items: itemIds.map((libraryItemId) => ({ libraryItemId })) } });
export const renamePlaylist = (id, name) => api(`/api/playlists/${id}`, { method: 'PATCH', body: { name } });
export const deletePlaylist = (id) => api(`/api/playlists/${id}`, { method: 'DELETE' });
export const addToPlaylist = (id, itemId) => api(`/api/playlists/${id}/item`, { method: 'POST', body: { libraryItemId: itemId } });
// Note: the server deletes a playlist when its last book is removed.
export const removeFromPlaylist = (id, itemId) => api(`/api/playlists/${id}/item/${itemId}`, { method: 'DELETE' });
export const reorderPlaylist = (id, itemIds) =>
  api(`/api/playlists/${id}`, { method: 'PATCH', body: { items: itemIds.map((libraryItemId) => ({ libraryItemId })) } });

// ---------- wish list ----------
// Audiobookshelf has no wish list, so the list is stored as JSON in the
// description of one private, empty playlist. That syncs it across your
// devices without touching anyone else's view. A copy is kept on the phone,
// and changes made offline are pushed the next time the app is online.
//
// Entry: { id, title, author, narrator, series, asin, cover, note, itemId?, addedAt }

const clean = (s, max = 300) => String(s ?? '').replace(/[<>]/g, '').slice(0, max);

export async function wishlist() {
  const local = (await kv.get('wishlist')) || { entries: [], updatedAt: 0, dirty: false };
  if (!navigator.onLine) return local.entries;
  try {
    const remote = await readRemoteWishlist();
    if (local.dirty && local.updatedAt >= (remote?.updatedAt || 0)) {
      await writeRemoteWishlist(local);
      local.dirty = false;
      await kv.set('wishlist', local);
      return local.entries;
    }
    if (remote) {
      await kv.set('wishlist', { ...remote, dirty: false });
      return remote.entries;
    }
  } catch (e) { console.warn('wishlist sync', e); }
  return local.entries;
}

async function findWishPlaylist() {
  const r = await api('/api/playlists');
  return (r.playlists || r.results || r || []).find((p) => p.name === WISHLIST_NAME) || null;
}

async function readRemoteWishlist() {
  const p = await findWishPlaylist();
  if (!p) return null;
  try {
    const data = JSON.parse(p.description || '{}');
    return { entries: Array.isArray(data.entries) ? data.entries : [], updatedAt: data.updatedAt || 0, playlistId: p.id };
  } catch { return { entries: [], updatedAt: 0, playlistId: p.id }; }
}

async function writeRemoteWishlist(list) {
  const body = JSON.stringify({ v: 1, note: 'Stored by Audiobook Client. Please do not edit.', updatedAt: list.updatedAt, entries: list.entries });
  let p = await findWishPlaylist();
  if (!p) {
    const libId = getAuth().libraryId;
    p = await api('/api/playlists', { method: 'POST', body: { libraryId: libId, name: WISHLIST_NAME, description: body, items: [] } });
  } else {
    await api(`/api/playlists/${p.id}`, { method: 'PATCH', body: { description: body } });
  }
}

async function saveWishlist(entries) {
  const list = { entries, updatedAt: Date.now(), dirty: true };
  await kv.set('wishlist', list);
  if (navigator.onLine) {
    try { await writeRemoteWishlist(list); list.dirty = false; await kv.set('wishlist', list); } catch (e) { console.warn(e); }
  }
  return entries;
}

async function currentWishes() {
  // Pull first so a change made on another device isn't overwritten.
  return navigator.onLine ? wishlist() : (await kv.get('wishlist'))?.entries || [];
}

export async function addWish(entry) {
  return addWishes([entry]);
}

export async function addWishes(list) {
  const entries = await currentWishes();
  const made = list.map((entry) => ({
    id: crypto.randomUUID(),
    title: clean(entry.title, 200),
    author: clean(entry.author, 200),
    narrator: clean(entry.narrator, 200),
    series: clean(entry.series, 200),
    asin: clean(entry.asin, 20),
    cover: /^https:\/\//.test(entry.cover || '') ? clean(entry.cover, 500) : '',
    note: clean(entry.note, 500),
    isbn: clean(entry.isbn, 20),
    itemId: entry.itemId || null,
    addedAt: Date.now(),
  }));
  return saveWishlist([...made, ...entries]);
}

export async function updateWish(id, changes) {
  const entries = (await currentWishes()).map((e) => (e.id === id ? { ...e, note: clean(changes.note ?? e.note, 500) } : e));
  return saveWishlist(entries);
}

export async function removeWish(id) {
  const entries = (await currentWishes()).filter((e) => e.id !== id);
  return saveWishlist(entries);
}

export async function wishForItem(itemId) {
  return ((await kv.get('wishlist'))?.entries || []).find((e) => e.itemId === itemId) || null;
}

// Search Audible (through your server, so no extra permissions needed).
export async function searchAudible(query) {
  const r = await api(`/api/search/books?provider=audible&title=${encodeURIComponent(query)}`);
  return (Array.isArray(r) ? r : []).slice(0, 15).map((b) => ({
    title: b.title,
    author: b.author,
    narrator: b.narrator,
    series: (b.series || []).map((s) => (s.sequence ? `${s.series} #${s.sequence}` : s.series)).join(', '),
    asin: b.asin,
    cover: b.cover,
    year: b.publishedYear,
    duration: b.duration, // minutes
  }));
}

// Loose title match, to spot wish-list books that have since been added to a library.
export const normTitle = (s) => String(s || '').toLowerCase().replace(/\(.*?\)|\[.*?\]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
