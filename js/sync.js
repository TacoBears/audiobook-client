// Progress and listening sessions.
//
// The phone is the source of truth while you listen. Each listening sitting is
// a "local session", the same kind the official mobile apps record when playing
// downloaded books. Sessions are saved to IndexedDB every few seconds and sent
// to POST /api/session/local-all whenever we're online. The server records the
// session (so it shows in the web client's listening stats) and updates your
// progress if ours is newer. No socket is involved, so nothing can disconnect.

import * as db from './db.js';
import { api, deviceInfo, getAuth, OfflineError } from './api.js';

export const events = new EventTarget();
const NEW_SESSION_GAP_MS = 30 * 60 * 1000; // a pause longer than this starts a new log entry

let current = null; // the session being listened to
let lastSave = 0;
let flushing = null;

const pad = (n) => String(n).padStart(2, '0');
function localDate(d) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export async function getProgress(itemId) {
  return db.get('progress', itemId);
}
export async function allProgress() {
  return db.all('progress');
}

async function saveProgress(itemId, fields) {
  const prev = (await db.get('progress', itemId)) || { libraryItemId: itemId };
  const next = { ...prev, ...fields };
  if (next.duration) next.progress = Math.min(1, next.currentTime / next.duration);
  await db.put('progress', next);
  events.dispatchEvent(new CustomEvent('progress', { detail: next }));
  return next;
}

// Called when playback starts. Reuses the open session for this book if the
// last activity was recent, otherwise starts a new log entry.
export async function beginSession(item, currentTime) {
  const now = Date.now();
  if (!current) {
    // iOS often closes the app in the background. Pick the last session back
    // up instead of starting a new log entry each time.
    const recent = (await db.all('sessions'))
      .filter((s) => s.libraryItemId === item.id && now - s.updatedAt < NEW_SESSION_GAP_MS)
      .sort((a, b) => b.updatedAt - a.updatedAt)[0];
    if (recent) current = recent;
  }
  if (current && current.libraryItemId === item.id && now - current.updatedAt < NEW_SESSION_GAP_MS) {
    return current;
  }
  if (current) await persist(true);
  const md = item.media.metadata || {};
  const d = new Date(now);
  current = {
    id: crypto.randomUUID(),
    libraryId: item.libraryId,
    libraryItemId: item.id,
    episodeId: null,
    mediaType: 'book',
    displayTitle: md.title || '',
    displayAuthor: (md.authors || []).map((a) => a.name).join(', ') || md.authorName || '',
    duration: item.media.duration,
    playMethod: 3, // LOCAL
    mediaPlayer: 'html5-pwa',
    mediaMetadata: md,
    chapters: item.media.chapters || [],
    coverPath: item.media.coverPath || null,
    date: localDate(d),
    dayOfWeek: DAYS[d.getDay()],
    timeListening: 0,
    startTime: currentTime,
    currentTime,
    startedAt: now,
    updatedAt: now,
    _synced: false,
  };
  await persist(true);
  return current;
}

// Called by the player about once a second while audio is playing.
export async function tick(item, currentTime, listenedSeconds) {
  if (!current || current.libraryItemId !== item.id) await beginSession(item, currentTime);
  current.currentTime = currentTime;
  current.timeListening += listenedSeconds;
  current.updatedAt = Date.now();
  current._synced = false;
  if (Date.now() - lastSave > 5000) await persist();
}

// Called on seek, pause, chapter jump: position changed without listening.
export async function updatePosition(item, currentTime) {
  if (current && current.libraryItemId === item.id) {
    current.currentTime = currentTime;
    current.updatedAt = Date.now();
    current._synced = false;
  }
  await saveProgress(item.id, { currentTime, duration: item.media.duration, updatedAt: Date.now() });
  if (current) await db.put('sessions', current);
}

async function persist(force = false) {
  if (!current) return;
  lastSave = Date.now();
  await db.put('sessions', current);
  await saveProgress(current.libraryItemId, {
    currentTime: current.currentTime,
    duration: current.duration,
    updatedAt: current.updatedAt,
  });
  if (force) events.dispatchEvent(new Event('sessions'));
}

export async function saveNow() { await persist(true); }

export async function pendingCount() {
  const sessions = await db.all('sessions');
  const prog = await db.all('progress');
  return sessions.filter((s) => !s._synced && s.timeListening > 0).length +
    prog.filter((p) => p.pendingFinished !== undefined).length;
}

// Sends every unsynced session (and any "mark finished" changes) to the server.
export function flush({ keepalive = false } = {}) {
  if (flushing) return flushing;
  flushing = (async () => {
    if (!getAuth() || !navigator.onLine) return false;
    if (current) await persist();
    const all = await db.all('sessions');
    // Sessions with no listening time are just "opened the book"; skip them.
    const dirty = all.filter((s) => !s._synced && s.timeListening > 0);
    let ok = true;
    if (dirty.length) {
      const payload = dirty.map(({ _synced, ...s }) => ({ ...s, timeListening: Math.round(s.timeListening) }));
      try {
        const res = await api('/api/session/local-all', {
          method: 'POST', keepalive,
          body: { deviceInfo: await deviceInfo(), sessions: payload },
        });
        const results = res?.results || [];
        for (const s of dirty) {
          const r = results.find((x) => x.id === s.id);
          if (r?.success || r?.error === 'Media item not found') {
            // Compare against the live copy: listening may have continued during the request.
            const live = current && current.id === s.id ? current : await db.get('sessions', s.id);
            if (live && live.updatedAt === s.updatedAt) {
              live._synced = true;
              await db.put('sessions', live);
            }
          } else ok = false;
        }
      } catch (e) {
        ok = false;
        if (!(e instanceof OfflineError)) console.warn('Session sync failed', e);
      }
    }
    // "Mark finished" / "mark not finished"
    for (const p of await db.all('progress')) {
      if (p.pendingFinished === undefined) continue;
      try {
        await api(`/api/me/progress/${p.libraryItemId}`, {
          method: 'PATCH',
          body: p.pendingFinished ? { isFinished: true } : { isFinished: false, currentTime: p.currentTime, progress: p.progress || 0 },
        });
        const { pendingFinished, ...rest } = p;
        await db.put('progress', rest);
      } catch { ok = false; }
    }
    await kv_setLastSync(ok);
    events.dispatchEvent(new Event('synced'));
    return ok;
  })().finally(() => { flushing = null; });
  return flushing;
}

async function kv_setLastSync(ok) {
  if (ok) await db.kv.set('lastSync', Date.now());
}

export async function markFinished(item, finished) {
  const duration = item.media.duration;
  await saveProgress(item.id, {
    isFinished: finished,
    currentTime: finished ? duration : 0,
    duration,
    updatedAt: Date.now(),
    pendingFinished: finished,
  });
  flush();
}

// Pulls progress from the server (e.g. you listened in the web client) and
// keeps whichever side is newer.
export async function pullServerProgress() {
  const me = await api('/api/me');
  for (const mp of me.mediaProgress || []) {
    if (mp.episodeId) continue;
    const local = await db.get('progress', mp.libraryItemId);
    const serverUpdated = mp.lastUpdate || 0;
    if (local && (local.updatedAt || 0) >= serverUpdated) continue;
    if (current && current.libraryItemId === mp.libraryItemId) continue; // don't yank the book you're playing
    await db.put('progress', {
      libraryItemId: mp.libraryItemId,
      currentTime: mp.currentTime || 0,
      duration: mp.duration || local?.duration || 0,
      progress: mp.progress || 0,
      isFinished: !!mp.isFinished,
      updatedAt: serverUpdated,
    });
  }
  events.dispatchEvent(new Event('progress'));
  return me;
}

// Server copy of the listening log, merged with local sessions that haven't synced.
export async function listeningLog(page = 0) {
  const local = await localLog();
  let server = [];
  let total = 0;
  let online = true;
  try {
    const res = await api(`/api/me/listening-sessions?itemsPerPage=50&page=${page}`);
    server = res.sessions || [];
    total = res.total || server.length;
  } catch { online = false; }
  return { sessions: mergeLog(local, server), online, total };
}

// Every session for one book, merged the same way.
export async function itemLog(itemId) {
  const local = (await localLog()).filter((s) => s.libraryItemId === itemId);
  const server = [];
  let online = true;
  try {
    for (let page = 0; ; page++) {
      const res = await api(`/api/me/item/listening-sessions/${itemId}?itemsPerPage=100&page=${page}`);
      server.push(...(res.sessions || []));
      if (!res.sessions?.length || server.length >= (res.total || 0)) break;
    }
  } catch { online = false; }
  return { sessions: mergeLog(local, server), online };
}

async function localLog() {
  return (await db.all('sessions')).filter((s) => s.timeListening >= 1);
}

function mergeLog(local, server) {
  const ids = new Set(server.map((s) => s.id));
  return [
    ...local.filter((s) => !ids.has(s.id)).map((s) => ({ ...s, _local: true })),
    ...server.map((s) => {
      const l = local.find((x) => x.id === s.id);
      return l && l.updatedAt > s.updatedAt ? { ...l, _local: true } : s;
    }),
  ].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

// Keep the local log from growing forever: drop synced sessions older than 60 days.
export async function pruneSessions() {
  const cutoff = Date.now() - 60 * 24 * 3600 * 1000;
  for (const s of await db.all('sessions')) {
    if (s._synced && s.updatedAt < cutoff) await db.del('sessions', s.id);
    if (s._synced && s.timeListening < 1 && (!current || s.id !== current.id)) await db.del('sessions', s.id);
  }
}

export function currentSession() { return current; }
