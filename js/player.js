// The audio engine. One <audio> element plays the book's files straight from
// the server (or from IndexedDB when downloaded). There is no socket and no
// server-side "stream" to lose: if a request fails (expired token, Wi-Fi
// hiccup, iOS dropping the connection during a long pause) we refresh the
// token, reload the file at the same spot and keep going.

import { mediaUrl, coverUrl, ensureFreshToken, tokenExpiresAt, refreshToken, OfflineError } from './api.js';
import * as sync from './sync.js';
import * as downloads from './downloads.js';
import { kv } from './db.js';

export const events = new EventTarget();
const audio = new Audio();
audio.preload = 'auto';
audio.preservesPitch = true;
audio.setAttribute('playsinline', '');

const S = {
  item: null,
  tracks: [],
  trackIndex: 0,
  offline: false,
  srcToken: null,      // token baked into the current src (streaming only)
  blobUrl: null,
  coverArt: null,
  rate: 1,
  skipBack: 15,
  skipForward: 30,
  wantPlaying: false,
  loading: false,
  error: null,
  sleep: null,         // { type: 'time', endsAt } | { type: 'chapter', chapterId }
  lastAudioTime: null,
  pausedAt: 0,
  retries: 0,
  waitingSince: 0,
  tickTimer: null,
};

function emit() { events.dispatchEvent(new Event('state')); }

export async function loadPrefs() {
  const p = (await kv.get('prefs')) || {};
  S.rate = p.rate || 1;
  S.skipBack = p.skipBack || 15;
  S.skipForward = p.skipForward || 30;
  S.smartRewind = p.smartRewind !== false;
  S.keepAlive = p.keepAlive ?? 15; // minutes
}
export async function savePrefs(changes) {
  const p = { ...((await kv.get('prefs')) || {}), ...changes };
  await kv.set('prefs', p);
  Object.assign(S, changes);
  setupMediaSession();
  emit();
}
export function prefs() { return { rate: S.rate, skipBack: S.skipBack, skipForward: S.skipForward, smartRewind: S.smartRewind, keepAlive: S.keepAlive }; }

// ---------- state helpers ----------
export function state() {
  const t = globalTime();
  const ch = chapterAt(t);
  return {
    item: S.item,
    playing: !audio.paused && !audio.ended && !S.softPaused,
    wantPlaying: S.wantPlaying,
    loading: S.loading,
    error: S.error,
    time: t,
    duration: S.item?.media.duration || 0,
    chapter: ch,
    chapterIndex: ch ? S.item.media.chapters.indexOf(ch) : -1,
    rate: S.rate,
    offline: S.offline,
    sleep: sleepInfo(),
    skipBack: S.skipBack,
    skipForward: S.skipForward,
    queue: S.queue ? { name: S.queue.name, ids: S.queue.ids } : null,
  };
}
export function currentItem() { return S.item; }

function globalTime() {
  if (S.softPaused) return S.softPos;
  const tr = S.tracks[S.trackIndex];
  if (!tr) return 0;
  return tr.startOffset + (audio.currentTime || 0);
}

function chapterAt(t) {
  const chs = S.item?.media.chapters || [];
  return chs.find((c) => t >= c.start && t < c.end) || (chs.length && t >= chs[chs.length - 1].end - 0.5 ? chs[chs.length - 1] : null);
}

function trackIndexAt(t) {
  for (let i = S.tracks.length - 1; i >= 0; i--) if (t >= S.tracks[i].startOffset) return i;
  return 0;
}

// ---------- loading ----------
// queue: { name, ids, load(id) } plays the next book in a playlist when one finishes.
export async function load(item, { startTime = null, autoplay = false, queue = null } = {}) {
  S.queue = queue;
  if (S.item && S.item.id !== item.id) {
    await savePosition();
    pauseInternal();
  }
  S.item = item;
  S.tracks = item.media.tracks || [];
  S.offline = await downloads.isDownloaded(item.id);
  S.error = null;
  S.sleep = S.sleep?.type === 'time' ? S.sleep : null;
  if (startTime == null) {
    const p = await sync.getProgress(item.id);
    startTime = p && !p.isFinished ? p.currentTime || 0 : 0;
  }
  await kv.set('lastItemId', item.id);
  await setCoverArt();
  await setTrack(trackIndexAt(startTime), startTime);
  setupMediaSession();
  emit();
  if (autoplay) await play();
}

async function setCoverArt() {
  if (S.coverArt?.startsWith('blob:')) URL.revokeObjectURL(S.coverArt);
  S.coverArt = (S.offline && (await downloads.coverBlobUrl(S.item.id))) || (navigator.onLine ? coverUrl(S.item.id, 512) : null);
}

async function sourceFor(track) {
  if (S.offline) {
    const url = await downloads.trackBlobUrl(S.item.id, track.ino);
    if (url) return { url, blob: true };
    S.offline = false; // download damaged or removed: fall back to streaming
  }
  try { await ensureFreshToken(15 * 60 * 1000); } catch (e) { if (!(e instanceof OfflineError)) throw e; }
  return { url: mediaUrl(track.contentUrl), blob: false };
}

// Points the audio element at the file containing `globalT` and seeks there.
async function setTrack(index, globalT) {
  const track = S.tracks[index];
  if (!track) return;
  S.loading = true;
  emit();
  const src = await sourceFor(track);
  if (S.blobUrl) { URL.revokeObjectURL(S.blobUrl); S.blobUrl = null; }
  if (src.blob) S.blobUrl = src.url;
  S.srcToken = src.blob ? null : tokenExpiresAt();
  S.trackIndex = index;
  const offset = Math.max(0, globalT - track.startOffset);
  audio.src = src.url;
  audio.defaultPlaybackRate = S.rate;
  audio.playbackRate = S.rate;
  S.lastAudioTime = null;
  await new Promise((resolve) => {
    let done = false;
    const finish = () => { if (done) return; done = true; cleanup(); resolve(); };
    const onMeta = () => {
      try { audio.currentTime = offset; } catch {}
      finish();
    };
    const cleanup = () => {
      audio.removeEventListener('loadedmetadata', onMeta);
      audio.removeEventListener('error', finish);
    };
    audio.addEventListener('loadedmetadata', onMeta);
    audio.addEventListener('error', finish);
    audio.load();
    setTimeout(finish, 20000);
  });
  S.loading = false;
  emit();
}

// ---------- transport ----------
// play() must reach audio.play() synchronously. A lock-screen or AirPods tap
// only gets a brief moment of runtime from iOS, so nothing slow (token
// refresh, database read) may run before playback starts. If the quick start
// fails, the slower reload path takes over.
export function play() {
  if (!S.item) return Promise.resolve();
  S.error = null;
  if (S.softPaused) return resumeFromSoftPause();
  S.wantPlaying = true;
  // Smart rewind: back up a few seconds after a long pause.
  let t = globalTime();
  if (S.smartRewind && S.pausedAt && Date.now() - S.pausedAt > 2 * 60 * 1000) t = Math.max(0, t - 5);
  S.pausedAt = 0;
  const broken = audio.error || audio.networkState === audio.NETWORK_NO_SOURCE || audio.readyState === 0 || audio.ended;
  if (!broken) {
    if (t !== globalTime()) { try { audio.currentTime = t - S.tracks[S.trackIndex].startOffset; } catch {} }
    audio.playbackRate = S.rate;
    const p = audio.play();
    emit();
    return p.then(afterPlay, (e) => playFailed(e, t));
  }
  emit();
  return slowPlay(t);
}

async function slowPlay(t) {
  try {
    await setTrack(trackIndexAt(t), t);
    audio.playbackRate = S.rate;
    await audio.play();
    await afterPlay();
  } catch (e) {
    await playFailed(e, t, true);
  }
}

async function afterPlay() {
  S.retries = 0;
  emit();
  await sync.beginSession(S.item, globalTime());
  // If the file was opened with a token that has since expired, the next
  // range request will fail and recover() reopens it. Refreshing now makes
  // that faster.
  if (!S.offline && S.srcToken && S.srcToken < Date.now() + 2 * 60 * 1000) refreshToken().catch(() => {});
}

async function playFailed(e, t, final = false) {
  if (e.name === 'NotAllowedError') {
    S.wantPlaying = false;
    S.error = 'Tap play to start.';
  } else if (e.name !== 'AbortError') {
    if (!final) return slowPlay(t);
    await recover('play failed: ' + e.message);
  }
  emit();
}

function pauseInternal() {
  S.wantPlaying = false;
  audio.pause();
}

export async function pause() {
  if (S.softPaused) return; // already paused
  // iOS bug: a home-screen web app that pauses in the background can't be
  // resumed from the lock screen after about 5 seconds
  // (https://bugs.webkit.org/show_bug.cgi?id=243258). To work around it,
  // pausing while the screen is locked mutes the audio and keeps it running,
  // so iOS keeps the app awake. Play unmutes and jumps back to where you
  // paused. After the grace period it becomes a real pause.
  if (document.visibilityState === 'hidden' && S.keepAlive > 0 && !audio.paused) return softPause();
  pauseInternal();
  S.pausedAt = Date.now();
  await savePosition();
  sync.flush();
  updatePositionState();
  emit();
}

async function softPause() {
  account();
  S.softPos = globalTime();
  S.softPaused = true;
  S.wantPlaying = false;
  S.pausedAt = Date.now();
  audio.muted = true;
  audio.playbackRate = 0.5; // less data while muted
  clearTimeout(S.softTimer);
  S.softTimer = setTimeout(() => endSoftPause(), S.keepAlive * 60 * 1000);
  try { navigator.mediaSession.playbackState = 'paused'; } catch {}
  await sync.updatePosition(S.item, S.softPos);
  await sync.saveNow();
  sync.flush();
  emit();
}

function leaveSoftPause() {
  clearTimeout(S.softTimer);
  const t = S.softPos;
  S.softPaused = false;
  S.softPos = null;
  return t;
}

// Grace period over (or the app came back to the foreground): pause for real
// at the spot where you paused.
function endSoftPause() {
  if (!S.softPaused) return;
  const t = leaveSoftPause();
  audio.pause();
  audio.muted = false;
  audio.playbackRate = S.rate;
  const idx = trackIndexAt(t);
  if (idx === S.trackIndex && !audio.ended) { try { audio.currentTime = t - S.tracks[idx].startOffset; } catch {} }
  else setTrack(idx, t);
  S.lastAudioTime = null;
  updatePositionState();
  emit();
}

function resumeFromSoftPause() {
  let t = leaveSoftPause();
  if (S.smartRewind && Date.now() - S.pausedAt > 2 * 60 * 1000) t = Math.max(0, t - 5);
  S.pausedAt = 0;
  S.wantPlaying = true;
  const idx = trackIndexAt(t);
  audio.muted = false;
  audio.playbackRate = S.rate;
  S.lastAudioTime = null;
  if (idx === S.trackIndex && !audio.ended && !audio.paused) {
    try { audio.currentTime = t - S.tracks[idx].startOffset; } catch {}
    emit();
    updatePositionState();
    return afterPlay();
  }
  emit();
  return slowPlay(t);
}

export function toggle() { return audio.paused || S.softPaused ? play() : pause(); }

export async function seek(t) {
  if (!S.item) return;
  if (S.softPaused) endSoftPause();
  t = Math.max(0, Math.min(t, S.item.media.duration - 0.25));
  const idx = trackIndexAt(t);
  if (idx !== S.trackIndex || audio.readyState === 0) {
    await setTrack(idx, t);
    if (S.wantPlaying) audio.play().catch(() => {});
  } else {
    audio.currentTime = t - S.tracks[idx].startOffset;
  }
  S.lastAudioTime = null;
  await sync.updatePosition(S.item, t);
  updatePositionState();
  emit();
}

export const skip = (sec) => seek(globalTime() + sec);
export const back = () => skip(-S.skipBack);
export const forward = () => skip(S.skipForward);

export function nextChapter() {
  const chs = S.item?.media.chapters || [];
  const t = globalTime();
  const next = chs.find((c) => c.start > t + 0.5);
  if (next) seek(next.start);
}
export function prevChapter() {
  const chs = S.item?.media.chapters || [];
  const t = globalTime();
  const cur = chapterAt(t);
  if (!cur) return seek(0);
  if (t - cur.start > 3) return seek(cur.start);
  const i = chs.indexOf(cur);
  seek(i > 0 ? chs[i - 1].start : 0);
}

export async function setRate(r) {
  S.rate = Math.round(r * 100) / 100;
  audio.defaultPlaybackRate = S.rate;
  audio.playbackRate = S.rate;
  await savePrefs({ rate: S.rate });
  updatePositionState();
}

// ---------- sleep timer ----------
export function setSleep(opt) {
  if (!opt) S.sleep = null;
  else if (opt === 'chapter') S.sleep = { type: 'chapter', chapterId: chapterAt(globalTime())?.id ?? null };
  else S.sleep = { type: 'time', endsAt: Date.now() + opt * 60 * 1000, minutes: opt };
  emit();
}
function sleepInfo() {
  if (!S.sleep) return null;
  if (S.sleep.type === 'chapter') return { type: 'chapter' };
  return { type: 'time', remaining: Math.max(0, S.sleep.endsAt - Date.now()) };
}
function checkSleep() {
  if (!S.sleep || audio.paused || S.softPaused) return;
  if (S.sleep.type === 'time' && Date.now() >= S.sleep.endsAt) {
    S.sleep = null;
    pause();
  } else if (S.sleep.type === 'chapter') {
    const t = globalTime();
    const ch = (S.item.media.chapters || []).find((c) => c.id === S.sleep.chapterId);
    if (!ch || t >= ch.end - 0.4) {
      S.sleep = null;
      pause();
      if (ch) seek(ch.end);
    }
  }
}

// ---------- listening accounting ----------
// Listening time is measured from how far the audio actually advanced, divided
// by the speed. That stays accurate even when iOS throttles timers in the
// background.
function account() {
  if (!S.item || audio.paused || S.softPaused) { S.lastAudioTime = null; return; }
  const now = audio.currentTime;
  if (S.lastAudioTime != null) {
    const d = now - S.lastAudioTime;
    if (d > 0 && d < 30 * S.rate) sync.tick(S.item, globalTime(), d / S.rate);
  }
  S.lastAudioTime = now;
}

async function savePosition() {
  if (!S.item) return;
  account();
  await sync.updatePosition(S.item, globalTime());
  await sync.saveNow();
}

// ---------- error recovery ----------
async function recover(reason) {
  if (S.offline || !S.item) return;
  console.warn('Recovering playback:', reason);
  if (S.retries >= 4) {
    S.error = navigator.onLine ? "Can't reach the server. Tap play to retry." : "You're offline and this book isn't downloaded.";
    S.wantPlaying = false;
    S.retries = 0;
    emit();
    return;
  }
  S.retries += 1;
  const t = globalTime();
  await new Promise((r) => setTimeout(r, 800 * S.retries));
  try { await refreshToken(); } catch {}
  await setTrack(S.trackIndex, t);
  if (S.wantPlaying) {
    try { await audio.play(); S.retries = 0; } catch (e) { if (e.name !== 'NotAllowedError') return recover('retry: ' + e.message); }
  }
  emit();
}

audio.addEventListener('error', () => {
  if (!S.item || S.loading) return;
  if (S.wantPlaying) recover('media error ' + (audio.error?.code || ''));
});

audio.addEventListener('waiting', () => { S.waitingSince = Date.now(); emit(); });
audio.addEventListener('playing', () => { S.waitingSince = 0; S.error = null; S.wantPlaying = true; emit(); updatePositionState(); });
audio.addEventListener('pause', () => {
  if (S.loading) return; // switching files, not a real pause
  // Paused by iOS (or the file ran out) during a soft pause: make it a real pause.
  if (S.softPaused) { if (audio.ended) S.skipEnded = true; endSoftPause(); return; }
  // Paused by iOS (call, Siri, headphones unplugged) rather than by us.
  if (S.wantPlaying && !audio.ended) { S.wantPlaying = false; S.pausedAt = Date.now(); savePosition(); sync.flush(); }
  emit();
});
audio.addEventListener('timeupdate', () => {
  account();
  checkSleep();
  emit();
});
audio.addEventListener('ended', async () => {
  if (S.softPaused || S.skipEnded) { S.skipEnded = false; return; } // muted run-out while paused
  account();
  if (S.trackIndex < S.tracks.length - 1) {
    const next = S.trackIndex + 1;
    await setTrack(next, S.tracks[next].startOffset);
    if (S.wantPlaying) audio.play().catch((e) => recover('next track: ' + e.message));
  } else {
    const wasPlaying = S.wantPlaying;
    S.wantPlaying = false;
    await savePosition();
    await sync.markFinished(S.item, true);
    emit();
    // Playing a playlist: move on to the next book.
    const q = S.queue;
    const nextId = q ? q.ids[q.ids.indexOf(S.item.id) + 1] : null;
    if (q && nextId && wasPlaying) {
      try {
        const next = await q.load(nextId);
        const p = await sync.getProgress(nextId);
        await load(next, { startTime: p?.isFinished ? 0 : null, autoplay: true, queue: q });
      } catch (e) { console.warn('Next in playlist failed', e); }
    }
  }
});

// Heartbeat: catch long stalls, save, sync.
let beat = 0;
setInterval(() => {
  if (!S.item) return;
  account();
  checkSleep();
  if (S.softPaused) return;
  if (S.wantPlaying && S.waitingSince && Date.now() - S.waitingSince > 15000 && !S.offline) {
    S.waitingSince = 0;
    recover('stalled');
  }
  beat += 1;
  if (!audio.paused && beat % 30 === 0) sync.flush();
  if (!audio.paused && beat % 5 === 0) updatePositionState();
  if (S.sleep?.type === 'time') emit();
}, 1000);

// ---------- lock screen / Control Center ----------
function setupMediaSession() {
  if (!('mediaSession' in navigator) || !S.item) return;
  const md = S.item.media.metadata;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: md.title || 'Audiobook',
    artist: md.authorName || (md.authors || []).map((a) => a.name).join(', '),
    album: chapterAt(globalTime())?.title || md.seriesName || '',
    artwork: S.coverArt ? [{ src: S.coverArt, sizes: '512x512', type: 'image/jpeg' }] : [],
  });
  const ms = navigator.mediaSession;
  const h = (a, fn) => { try { ms.setActionHandler(a, fn); } catch {} };
  h('play', () => play());
  h('pause', () => (S.softPaused ? play() : pause()));
  h('stop', () => pause());
  h('seekbackward', (d) => skip(-(d.seekOffset || S.skipBack)));
  h('seekforward', (d) => skip(d.seekOffset || S.skipForward));
  h('seekto', (d) => seek(d.seekTime));
  h('previoustrack', null);
  h('nexttrack', null);
}

let lastChapterId = null;
function updatePositionState() {
  if (!('mediaSession' in navigator) || !S.item) return;
  try {
    navigator.mediaSession.setPositionState({
      duration: S.item.media.duration,
      playbackRate: S.rate,
      position: Math.min(globalTime(), S.item.media.duration),
    });
  } catch {}
  const ch = chapterAt(globalTime());
  if (ch && ch.id !== lastChapterId) { lastChapterId = ch.id; setupMediaSession(); }
  navigator.mediaSession.playbackState = audio.paused || S.softPaused ? 'paused' : 'playing';
}

// Save on the way out: app switched, screen locked, PWA closed.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && S.softPaused) endSoftPause();
  if (document.visibilityState === 'hidden') {
    savePosition().then(() => sync.flush({ keepalive: true }));
  }
});
window.addEventListener('pagehide', () => { savePosition(); sync.flush({ keepalive: true }); });
