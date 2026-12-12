// Offline downloads. Each audio file is fetched in a stream and written to
// IndexedDB in ~4 MB pieces, so a big book never has to fit in memory. If the
// download is interrupted it resumes from the last saved piece using an HTTP
// Range request. At play time the pieces are joined into one Blob (no copying)
// and handed to the audio element.

import * as db from './db.js';
import { api, mediaUrl, coverUrl, ensureFreshToken } from './api.js';

export const events = new EventTarget();
const CHUNK = 4 * 1024 * 1024;
const active = new Map(); // itemId -> AbortController

function emit(state) { events.dispatchEvent(new CustomEvent('change', { detail: state })); }

export async function getState(itemId) { return db.get('downloads', itemId); }
export async function allStates() { return db.all('downloads'); }
export function isActive(itemId) { return active.has(itemId); }

const range = (itemId, ino) => IDBKeyRange.bound([itemId, ino, 0], [itemId, ino, Infinity]);
const itemRange = (itemId) => IDBKeyRange.bound([itemId], [itemId, []]);

export async function requestPersistence() {
  try {
    if (navigator.storage?.persist && !(await navigator.storage.persisted())) await navigator.storage.persist();
  } catch {}
}

export async function storageEstimate() {
  try { return await navigator.storage.estimate(); } catch { return null; }
}

export async function download(item) {
  if (active.has(item.id)) return;
  const ctrl = new AbortController();
  active.set(item.id, ctrl);
  await requestPersistence();

  const tracks = item.media.tracks;
  let state = (await getState(item.id)) || {
    itemId: item.id,
    title: item.media.metadata.title,
    author: item.media.metadata.authorName,
    status: 'queued',
    totalBytes: tracks.reduce((n, t) => n + (t.metadata?.size || 0), 0),
    tracks: tracks.map((t) => ({ ino: t.ino, size: t.metadata?.size || 0, bytes: 0, chunks: 0, mimeType: t.mimeType, done: false })),
    startedAt: Date.now(),
  };
  state.status = 'downloading';
  state.error = null;
  await db.put('downloads', state);
  emit(state);

  try {
    // Keep a copy of the book details and cover for offline use.
    await db.put('items', item);
    try {
      const cover = await fetch(coverUrl(item.id, 600), { credentials: 'omit', signal: ctrl.signal });
      if (cover.ok) await db.put('covers', await cover.blob(), item.id);
    } catch (e) { if (ctrl.signal.aborted) throw e; }

    for (const t of state.tracks) {
      if (t.done) continue;
      await downloadTrack(item, state, t, ctrl.signal);
    }
    state.status = 'done';
    state.finishedAt = Date.now();
    await db.put('downloads', state);
    emit(state);
  } catch (e) {
    state.status = ctrl.signal.aborted ? 'paused' : 'error';
    state.error = ctrl.signal.aborted ? null : (e.message || String(e));
    await db.put('downloads', state);
    emit(state);
  } finally {
    active.delete(item.id);
  }
}

async function downloadTrack(item, state, t, signal) {
  await ensureFreshToken(10 * 60 * 1000);
  const url = mediaUrl(`/api/items/${item.id}/file/${t.ino}`);
  const headers = t.bytes > 0 ? { Range: `bytes=${t.bytes}-` } : {};
  const res = await fetch(url, { credentials: 'omit', headers, signal });
  if (!res.ok) throw new Error(`Download failed (HTTP ${res.status})`);
  if (t.bytes > 0 && res.status !== 206) {
    // Server ignored the Range header: start this file over.
    await db.delRange('chunks', range(item.id, t.ino));
    t.bytes = 0; t.chunks = 0;
  }
  if (!t.mimeType) t.mimeType = res.headers.get('content-type') || 'audio/mpeg';

  const reader = res.body.getReader();
  let buf = [];
  let bufLen = 0;
  let lastEmit = 0;
  const writeChunk = async () => {
    if (!bufLen) return;
    const blob = new Blob(buf, { type: t.mimeType });
    await db.put('chunks', blob, [item.id, t.ino, t.chunks]);
    t.chunks += 1;
    t.bytes += bufLen;
    buf = []; bufLen = 0;
    await db.put('downloads', state);
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf.push(value);
    bufLen += value.byteLength;
    if (bufLen >= CHUNK) await writeChunk();
    if (Date.now() - lastEmit > 400) {
      lastEmit = Date.now();
      emit({ ...state, liveBytes: bufLen });
    }
  }
  await writeChunk();
  t.done = true;
  if (!t.size) t.size = t.bytes;
  await db.put('downloads', state);
  emit(state);
}

export function pause(itemId) {
  active.get(itemId)?.abort();
}

export async function remove(itemId) {
  active.get(itemId)?.abort();
  await db.delRange('chunks', itemRange(itemId));
  await db.del('covers', itemId);
  await db.del('downloads', itemId);
  emit({ itemId, status: 'none' });
}

export function downloadedBytes(state) {
  return state ? state.tracks.reduce((n, t) => n + t.bytes, 0) : 0;
}

// Returns a playable Blob URL for one audio file of a downloaded book, or null.
export async function trackBlobUrl(itemId, ino) {
  const state = await getState(itemId);
  const t = state?.tracks.find((x) => x.ino === ino);
  if (!t?.done) return null;
  const parts = [];
  for (let i = 0; i < t.chunks; i++) {
    const b = await db.get('chunks', [itemId, ino, i]);
    if (!b) return null;
    parts.push(b);
  }
  return URL.createObjectURL(new Blob(parts, { type: t.mimeType || 'audio/mpeg' }));
}

export async function coverBlobUrl(itemId) {
  const b = await db.get('covers', itemId);
  return b ? URL.createObjectURL(b) : null;
}

export async function isDownloaded(itemId) {
  const s = await getState(itemId);
  return s?.status === 'done';
}

// Re-fetch the book details if online (so offline copy stays current).
export async function refreshItem(itemId) {
  const item = await api(`/api/items/${itemId}?expanded=1`);
  await db.put('items', item);
  return item;
}
