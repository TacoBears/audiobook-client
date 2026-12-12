import * as db from './db.js';
import * as API from './api.js';
import * as sync from './sync.js';
import * as player from './player.js';
import * as downloads from './downloads.js';

const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---------- formatting ----------
function clock(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}
function human(sec) {
  sec = Math.max(0, Math.round(sec || 0));
  const h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60);
  if (h && m) return `${h}h ${m}m`;
  if (h) return `${h}h`;
  if (m) return `${m}m`;
  return `${sec}s`;
}
function bytes(n) {
  if (!n) return '0 MB';
  if (n > 1e9) return (n / 1e9).toFixed(2) + ' GB';
  return Math.round(n / 1e6) + ' MB';
}
function dayLabel(dateStr) {
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const d = new Date(dateStr + 'T00:00:00');
  const diff = Math.round((today - d) / 86400000);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  return d.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' });
}

let toastTimer;
function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), ms);
}

// ---------- covers ----------
const coverBlobCache = new Map();
async function coverSrc(itemId, width = 300) {
  if (navigator.onLine) return API.coverUrl(itemId, width);
  if (coverBlobCache.has(itemId)) return coverBlobCache.get(itemId);
  const url = await downloads.coverBlobUrl(itemId);
  // Not downloaded: the service worker may still have the cover cached.
  const result = url || API.coverUrl(itemId, width);
  coverBlobCache.set(itemId, result);
  return result;
}
// Books without a cover get a tile with their title instead of a broken image.
window.__noCover = (img) => {
  const id = img.dataset.id;
  const title = libEntry(id)?.title || (currentRoute === 'item' ? $('#title').textContent : '');
  const ph = document.createElement('div');
  ph.className = 'cover-ph' + (img.classList.contains('big') ? ' big' : '');
  ph.textContent = title || '🎧';
  img.replaceWith(ph);
};
function coverImg(itemId, cls = 'cover', width = 300) {
  const id = 'c' + Math.random().toString(36).slice(2);
  coverSrc(itemId, width).then((src) => { const el = document.getElementById(id); if (el) el.src = src; });
  return `<img id="${id}" data-id="${itemId}" class="${cls}" alt="" loading="lazy" onerror="window.__noCover(this)">`;
}

// ---------- library data ----------
let library = { id: null, name: '', items: [], loadedAt: 0 };

async function loadLibraryCache() {
  const a = API.getAuth();
  const cached = await db.kv.get('library:' + a.libraryId);
  if (cached) library = cached;
  return library;
}

async function ensureLibraryId() {
  const a = API.getAuth();
  if (a.libraryId) return a.libraryId;
  const res = await API.api('/api/libraries');
  const libs = res.libraries || res;
  const book = libs.find((l) => l.mediaType === 'book') || libs[0];
  if (!book) throw new Error('No libraries on this server.');
  await API.setLibrary(book.id);
  return book.id;
}

async function refreshLibrary() {
  const libId = await ensureLibraryId();
  const items = [];
  let page = 0;
  let name = library.name;
  try { name = (await API.api(`/api/libraries/${libId}`)).name || name; } catch {}
  for (;;) {
    const res = await API.api(`/api/libraries/${libId}/items?limit=200&page=${page}&minified=1&sort=media.metadata.title`);
    for (const r of res.results || []) {
      const md = r.media?.metadata || {};
      items.push({
        id: r.id,
        title: md.title || '(untitled)',
        author: md.authorName || '',
        series: md.seriesName || '',
        narrator: md.narratorName || '',
        duration: r.media?.duration || 0,
        numTracks: r.media?.numTracks ?? r.media?.numAudioFiles ?? 1,
        addedAt: r.addedAt,
      });
    }
    if (!res.results?.length || items.length >= (res.total || 0)) break;
    page += 1;
  }
  library = { id: libId, name, items, loadedAt: Date.now() };
  await db.kv.set('library:' + libId, library);
  return library;
}

async function getItem(id, { fresh = true } = {}) {
  const cached = await db.get('items', id);
  if (cached && (!fresh || !navigator.onLine)) return cached;
  try {
    const item = await API.api(`/api/items/${id}?expanded=1`);
    await db.put('items', item);
    return item;
  } catch (e) {
    if (cached) return cached;
    throw e;
  }
}

function libEntry(id) { return library.items.find((i) => i.id === id); }

// ---------- routing ----------
const routes = {
  home: renderHome,
  library: renderLibrary,
  item: renderItem,
  log: renderLog,
  settings: renderSettings,
};
let currentRoute = '';

async function route() {
  if (!API.getAuth()) return showLogin();
  const [name, arg] = (location.hash.replace(/^#\/?/, '') || 'home').split('/');
  const fn = routes[name] || renderHome;
  currentRoute = name;
  document.querySelectorAll('.tabbar a').forEach((a) => a.classList.toggle('active', a.dataset.tab === name));
  $('#back-btn').hidden = name !== 'item';
  window.scrollTo(0, 0);
  try { await fn(arg); } catch (e) {
    console.error(e);
    $('#view').innerHTML = `<div class="empty"><p>Something went wrong.</p><p class="small muted">${esc(e.message)}</p></div>`;
  }
}

function setTitle(t) { $('#title').textContent = t; }

// ---------- HOME ----------
async function renderHome() {
  setTitle('Home');
  const view = $('#view');
  const prog = (await sync.allProgress())
    .filter((p) => !p.isFinished && p.currentTime > 5)
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .slice(0, 12);
  const dls = (await downloads.allStates()).sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));

  const card = (id, title, sub, pct) => `
    <a class="card-book" href="#/item/${id}">
      ${coverImg(id, 'cover', 300)}
      ${pct != null ? `<div class="pbar"><div style="width:${Math.round(pct * 100)}%"></div></div>` : ''}
      <div class="ellipsis small b">${esc(title)}</div>
      <div class="ellipsis small muted">${esc(sub)}</div>
    </a>`;

  const titleFor = async (id) => {
    const e = libEntry(id);
    if (e) return { title: e.title, author: e.author };
    const it = await db.get('items', id);
    return it ? { title: it.media.metadata.title, author: it.media.metadata.authorName } : null;
  };

  const cont = [];
  for (const p of prog) {
    const t = await titleFor(p.libraryItemId);
    if (t) cont.push(card(p.libraryItemId, t.title, `${human((p.duration || 0) - p.currentTime)} left`, p.progress));
  }
  const dl = dls.map((d) => card(d.itemId, d.title, d.status === 'done' ? '✓ Downloaded' : d.status === 'downloading' ? 'Downloading…' : 'Download paused', null));

  view.innerHTML = `
    <h2 class="section">Continue listening</h2>
    ${cont.length ? `<div class="hscroll">${cont.join('')}</div>` : `<p class="muted pad">Nothing in progress yet. Pick something from the <a href="#/library">Library</a>.</p>`}
    <h2 class="section">On this phone</h2>
    ${dl.length ? `<div class="hscroll">${dl.join('')}</div>` : `<p class="muted pad">Download a book from its page to listen offline.</p>`}
  `;
}

// ---------- LIBRARY ----------
let libQuery = '';
let libSort = 'title';
async function renderLibrary() {
  setTitle(library.name || 'Library');
  const view = $('#view');
  view.innerHTML = `
    <div class="searchbar">
      <input id="lib-search" type="search" placeholder="Search title, author, series, narrator" value="${esc(libQuery)}" autocorrect="off">
      <select id="lib-sort">
        <option value="title">Title</option>
        <option value="author">Author</option>
        <option value="added">Recently added</option>
      </select>
    </div>
    <div id="lib-count" class="small muted pad"></div>
    <div id="lib-grid" class="grid"></div>`;
  $('#lib-sort').value = libSort;
  const draw = () => {
    const q = libQuery.toLowerCase().trim();
    let list = library.items;
    if (q) list = list.filter((i) => `${i.title} ${i.author} ${i.series} ${i.narrator}`.toLowerCase().includes(q));
    list = [...list];
    if (libSort === 'author') list.sort((a, b) => a.author.localeCompare(b.author) || a.title.localeCompare(b.title));
    else if (libSort === 'added') list.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
    $('#lib-count').textContent = library.items.length
      ? `${list.length} of ${library.items.length} books`
      : navigator.onLine ? 'Loading library…' : 'Library not loaded yet. Connect once to load it.';
    $('#lib-grid').innerHTML = list.slice(0, 300).map((i) => `
      <a class="card-book" href="#/item/${i.id}">
        ${coverImg(i.id, 'cover', 300)}
        <div class="ellipsis small b">${esc(i.title)}</div>
        <div class="ellipsis small muted">${esc(i.author)}</div>
      </a>`).join('') + (list.length > 300 ? `<p class="muted small pad">Showing the first 300. Search to narrow it down.</p>` : '');
  };
  draw();
  $('#lib-search').addEventListener('input', (e) => { libQuery = e.target.value; draw(); });
  $('#lib-sort').addEventListener('change', (e) => { libSort = e.target.value; draw(); });
  if (navigator.onLine && Date.now() - library.loadedAt > 5 * 60 * 1000) {
    try { await refreshLibrary(); if (currentRoute === 'library') { setTitle(library.name || 'Library'); draw(); } } catch (e) { console.warn(e); }
  }
}

// ---------- ITEM ----------
async function renderItem(id) {
  const view = $('#view');
  const entry = libEntry(id);
  setTitle(entry?.title || '');
  view.innerHTML = `<div class="empty muted">Loading…</div>`;
  let item;
  try { item = await getItem(id); } catch (e) {
    view.innerHTML = `<div class="empty"><p>Couldn't load this book.</p><p class="small muted">${navigator.onLine ? esc(e.message) : "You're offline and this book isn't saved on the phone."}</p></div>`;
    return;
  }
  if (currentRoute !== 'item') return;
  const md = item.media.metadata;
  setTitle(md.title);
  const open = { desc: false, chapters: false };
  const draw = async () => {
    const p = await sync.getProgress(id);
    const dl = await downloads.getState(id);
    const isCur = player.currentItem()?.id === id;
    const st = player.state();
    const pct = p?.isFinished ? 1 : p?.progress || 0;
    const chs = item.media.chapters || [];
    const size = item.media.tracks.reduce((n, t) => n + (t.metadata?.size || 0), 0);
    let dlHtml;
    if (!dl) dlHtml = `<button class="btn" data-act="dl">⬇︎ Download (${bytes(size)})</button>`;
    else if (dl.status === 'done') dlHtml = `<button class="btn" data-act="rm">✓ Downloaded · Remove</button>`;
    else {
      const got = downloads.downloadedBytes(dl) + (dl.liveBytes || 0);
      const running = downloads.isActive(id);
      dlHtml = `<div class="dlrow">
        <div class="pbar big"><div style="width:${dl.totalBytes ? Math.round((got / dl.totalBytes) * 100) : 0}%"></div></div>
        <div class="small muted">${running ? 'Downloading' : dl.status === 'error' ? 'Failed' : 'Paused'} · ${bytes(got)} of ${bytes(dl.totalBytes)}${dl.error ? ' · ' + esc(dl.error) : ''}</div>
        <div class="row">${running ? `<button class="btn small" data-act="dlpause">Pause</button>` : `<button class="btn small" data-act="dl">Resume</button>`}
        <button class="btn small" data-act="rm">Cancel</button></div></div>`;
    }
    const keepScroll = view.querySelector('.fold .chapters')?.scrollTop || 0;
    view.innerHTML = `
      <div class="item-head">
        ${coverImg(id, 'cover big', 600)}
        <div class="item-info">
          <h2>${esc(md.title)}</h2>
          ${md.subtitle ? `<div class="muted">${esc(md.subtitle)}</div>` : ''}
          <div>${esc(md.authorName || '')}</div>
          ${md.narratorName ? `<div class="small muted">Narrated by ${esc(md.narratorName)}</div>` : ''}
          ${md.seriesName ? `<div class="small muted">${esc(md.seriesName)}</div>` : ''}
          <div class="small muted">${human(item.media.duration)} · ${chs.length} chapters</div>
        </div>
      </div>
      <div class="pbar big"><div style="width:${Math.round(pct * 100)}%"></div></div>
      <div class="small muted pad-s">${p?.isFinished ? 'Finished' : p?.currentTime ? `${clock(p.currentTime)} of ${clock(item.media.duration)} · ${human(item.media.duration - p.currentTime)} left` : 'Not started'}</div>
      <div class="actions">
        <button class="btn primary wide" data-act="play">${isCur && st.playing ? '❚❚ Pause' : p?.currentTime && !p.isFinished ? '▶ Resume' : '▶ Play'}</button>
        ${dlHtml}
        <button class="btn" data-act="finish">${p?.isFinished ? 'Mark as not finished' : 'Mark as finished'}</button>
      </div>
      ${md.description ? `<details class="fold" data-fold="desc" ${open.desc ? 'open' : ''}><summary><span>Description</span></summary><div class="small fold-body">${esc(md.description.replace(/<[^>]+>/g, ' '))}</div></details>` : ''}
      ${chs.length ? (() => {
        // Highlight where you are: the playing position, or your saved spot.
        const at = isCur ? st.time : p?.currentTime || 0;
        const curCh = chs.find((c) => at >= c.start && at < c.end);
        return `<details class="fold" data-fold="chapters" ${open.chapters ? 'open' : ''}>
          <summary><span>Chapters <span class="muted">(${chs.length})</span></span>${curCh && at > 0 ? `<span class="small muted ellipsis fold-now">Now: ${esc(curCh.title)}</span>` : ''}</summary>
          <ol class="chapters fold-body">${chs.map((c) => `
            <li data-start="${c.start}" class="${curCh?.id === c.id && at > 0 ? 'current' : ''}">
              <span class="ellipsis">${esc(c.title)}</span><span class="small muted">${clock(c.start)}</span></li>`).join('')}</ol>
        </details>`;
      })() : ''}
    `;
    const list = view.querySelector('.fold .chapters');
    if (list) list.scrollTop = keepScroll;
  };
  await draw();
  if (foldListener) view.removeEventListener('toggle', foldListener, true);
  foldListener = (e) => {
    const d = e.target;
    if (!d.dataset?.fold || open[d.dataset.fold] === d.open) return; // redraws re-fire toggle
    open[d.dataset.fold] = d.open;
    if (d.dataset.fold === 'chapters' && d.open) {
      const list = d.querySelector('.chapters');
      const cur = d.querySelector('li.current');
      if (list && cur) list.scrollTop = cur.offsetTop - list.offsetTop - list.clientHeight / 2 + cur.clientHeight / 2;
    }
  };
  view.addEventListener('toggle', foldListener, true);
  view.onclick = async (e) => {
    const li = e.target.closest('li[data-start]');
    if (li) {
      if (player.currentItem()?.id !== id) await player.load(item, { startTime: +li.dataset.start, autoplay: true });
      else { await player.seek(+li.dataset.start); if (!player.state().playing) player.play(); }
      draw();
      return;
    }
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (!act) return;
    if (act === 'play') {
      if (player.currentItem()?.id === id) await player.toggle();
      else {
        const p = await sync.getProgress(id);
        await player.load(item, { startTime: p?.isFinished ? 0 : null, autoplay: true });
      }
    } else if (act === 'dl') {
      if (!navigator.onLine) return toast("You're offline.");
      try { item = await downloads.refreshItem(id); } catch {}
      downloads.download(item);
    } else if (act === 'dlpause') downloads.pause(id);
    else if (act === 'rm') {
      if (player.currentItem()?.id === id && player.state().offline && !navigator.onLine) return toast("Can't remove the book you're playing while offline.");
      if (confirm('Remove the downloaded copy from this phone?')) await downloads.remove(id);
    } else if (act === 'finish') {
      const p = await sync.getProgress(id);
      await sync.markFinished(item, !p?.isFinished);
    }
    draw();
  };
  const redraw = () => { if (currentRoute === 'item' && location.hash.endsWith(id)) draw(); };
  itemListeners.forEach((off) => off());
  itemListeners = [
    listen(downloads.events, 'change', (e) => { if (e.detail.itemId === id) redraw(); }),
    listen(sync.events, 'progress', redraw),
  ];
}
let itemListeners = [];
let foldListener = null;
function listen(target, type, fn) {
  let pending = false;
  const throttled = (e) => { if (pending) return; pending = true; setTimeout(() => { pending = false; fn(e); }, 300); };
  target.addEventListener(type, throttled);
  return () => target.removeEventListener(type, throttled);
}

// ---------- LOG ----------
async function renderLog() {
  setTitle('Listening log');
  const view = $('#view');
  view.innerHTML = `<div class="empty muted">Loading…</div>`;
  const { sessions, online } = await sync.listeningLog();
  if (currentRoute !== 'log') return;
  const startOfToday = new Date(); startOfToday.setHours(0, 0, 0, 0);
  const startOfWeek = new Date(startOfToday); startOfWeek.setDate(startOfWeek.getDate() - 6);
  const sum = (from) => sessions.filter((s) => (s.updatedAt || 0) >= from.getTime()).reduce((n, s) => n + (s.timeListening || 0), 0);
  const groups = new Map();
  for (const s of sessions) {
    const k = s.date || new Date(s.updatedAt).toISOString().slice(0, 10);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(s);
  }
  const device = (s) => s._local ? 'This phone' : s.deviceInfo?.clientName === 'Audiobook Client (web)' ? 'This app' : (s.deviceInfo?.clientName || s.deviceInfo?.browserName || s.mediaPlayer || '');
  view.innerHTML = `
    <div class="stats">
      <div><b>${human(sum(startOfToday))}</b><span>Today</span></div>
      <div><b>${human(sum(startOfWeek))}</b><span>Last 7 days</span></div>
    </div>
    ${online ? '' : `<p class="small muted pad">Offline: showing sessions recorded on this phone only.</p>`}
    ${sessions.length ? [...groups.entries()].map(([day, list]) => `
      <h3 class="section">${esc(dayLabel(day))} <span class="muted small">${human(list.reduce((n, s) => n + (s.timeListening || 0), 0))}</span></h3>
      <ul class="log">${list.map((s) => `
        <li><a href="#/item/${s.libraryItemId}">
          <div class="ellipsis b">${esc(s.displayTitle)}</div>
          <div class="small muted">${human(s.timeListening)} · ${clock(s.startTime)} → ${clock(s.currentTime)} · ${new Date(s.startedAt || s.updatedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</div>
          <div class="small muted">${esc(device(s))}${s._local ? (s._synced ? ' · synced' : ' · <span class="warn">waiting to sync</span>') : ''}</div>
        </a></li>`).join('')}</ul>`).join('') : `<div class="empty muted">No listening yet.</div>`}
  `;
}

// ---------- SETTINGS ----------
async function renderSettings() {
  setTitle('Settings');
  const a = API.getAuth();
  const p = player.prefs();
  const pending = await sync.pendingCount();
  const lastSync = await db.kv.get('lastSync');
  const est = await downloads.storageEstimate();
  const dls = await downloads.allStates();
  const persisted = navigator.storage?.persisted ? await navigator.storage.persisted().catch(() => false) : false;
  let libs = [];
  if (navigator.onLine) { try { const r = await API.api('/api/libraries'); libs = r.libraries || r; } catch {} }
  if (currentRoute !== 'settings') return;
  const opt = (vals, cur) => vals.map((v) => `<option value="${v}" ${v === cur ? 'selected' : ''}>${v}s</option>`).join('');
  $('#view').innerHTML = `
    <div class="group">
      <div class="row-item"><span>Signed in as</span><b>${esc(a.username)}</b></div>
      <div class="row-item"><span>Server</span><span class="small muted ellipsis">${esc(a.server)}</span></div>
      ${libs.length > 1 ? `<label class="row-item"><span>Library</span><select id="set-lib">${libs.map((l) => `<option value="${l.id}" ${l.id === a.libraryId ? 'selected' : ''}>${esc(l.name)}</option>`).join('')}</select></label>` : ''}
    </div>
    <div class="group">
      <h3>Sync</h3>
      <div class="row-item"><span>Waiting to sync</span><b>${pending}</b></div>
      <div class="row-item"><span>Last synced</span><span class="muted">${lastSync ? new Date(lastSync).toLocaleString() : 'Never'}</span></div>
      <button class="btn wide" id="sync-now">Sync now</button>
    </div>
    <div class="group">
      <h3>Player</h3>
      <label class="row-item"><span>Skip back</span><select id="set-back">${opt([5, 10, 15, 30, 45, 60], p.skipBack)}</select></label>
      <label class="row-item"><span>Skip forward</span><select id="set-fwd">${opt([10, 15, 30, 45, 60, 90], p.skipForward)}</select></label>
      <label class="row-item"><span>Rewind 5s after a pause over 2 min</span><input type="checkbox" id="set-smart" ${p.smartRewind ? 'checked' : ''}></label>
      <label class="row-item"><span>Keep lock-screen play working after a pause for</span><select id="set-keep">${[[0, 'Off'], [5, '5 min'], [15, '15 min'], [30, '30 min'], [60, '1 hour']].map(([v, l]) => `<option value="${v}" ${v === p.keepAlive ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
      <p class="small muted">iOS stops home-screen apps a few seconds after you pause from the lock screen, so play won't work there. With this on, a lock-screen pause just mutes the book and stays ready. Play picks up exactly where you paused.</p>
    </div>
    <div class="group">
      <h3>Downloads</h3>
      <div class="row-item"><span>Used by this app</span><span class="muted">${est ? bytes(est.usage) : '?'}${est?.quota ? ' of ' + bytes(est.quota) + ' allowed' : ''}</span></div>
      <div class="row-item"><span>Protected from cleanup</span><span class="muted">${persisted ? 'Yes' : 'No (add to Home Screen)'}</span></div>
      ${dls.map((d) => `<div class="row-item"><a href="#/item/${d.itemId}" class="ellipsis">${esc(d.title)}</a><span class="small muted">${bytes(downloads.downloadedBytes(d))}${d.status === 'done' ? '' : ' · ' + d.status}</span><button class="btn small" data-rm="${d.itemId}">Remove</button></div>`).join('') || '<p class="small muted">No downloads.</p>'}
    </div>
    <div class="group">
      <button class="btn wide danger" id="logout">Sign out</button>
      <p class="small muted center">Audiobook Client ${API.APP_VERSION}. Signing out keeps downloads; sign back in to the same server to use them.</p>
    </div>`;
  $('#sync-now').onclick = async () => {
    const ok = await sync.flush();
    try { await sync.pullServerProgress(); } catch {}
    toast(ok ? 'Synced' : navigator.onLine ? 'Some items failed to sync. Will retry.' : "You're offline");
    renderSettings();
  };
  $('#set-back').onchange = (e) => player.savePrefs({ skipBack: +e.target.value });
  $('#set-fwd').onchange = (e) => player.savePrefs({ skipForward: +e.target.value });
  $('#set-smart').onchange = (e) => player.savePrefs({ smartRewind: e.target.checked });
  $('#set-keep').onchange = (e) => player.savePrefs({ keepAlive: +e.target.value });
  const lib = $('#set-lib');
  if (lib) lib.onchange = async (e) => { await API.setLibrary(e.target.value); library = { id: null, name: '', items: [], loadedAt: 0 }; await loadLibraryCache(); toast('Library switched'); };
  $('#view').querySelectorAll('[data-rm]').forEach((b) => (b.onclick = async () => {
    if (confirm('Remove this download?')) { await downloads.remove(b.dataset.rm); renderSettings(); }
  }));
  $('#logout').onclick = async () => {
    if (!confirm('Sign out?')) return;
    await player.pause();
    await sync.flush();
    await API.logout();
    location.hash = '';
    showLogin();
  };
}

// ---------- PLAYER UI ----------
let scrubbing = false;
let lastItemId = null;
function renderPlayerUI() {
  const st = player.state();
  const item = st.item;
  $('#mini').hidden = !item;
  document.body.classList.toggle('has-mini', !!item);
  if (!item) return;
  const md = item.media.metadata;
  if (item.id !== lastItemId) {
    lastItemId = item.id;
    coverSrc(item.id, 300).then((s) => ($('#mini-cover').src = s));
    coverSrc(item.id, 800).then((s) => ($('#p-cover').src = s));
    $('#mini-title').textContent = md.title;
    $('#p-book').textContent = md.title + (md.authorName ? ' · ' + md.authorName : '');
    $('#p-book-small').textContent = md.title;
  }
  const playIcon = st.loading && st.wantPlaying ? '<span class="spinner"></span>' : st.playing || st.wantPlaying ? '❚❚' : '▶';
  $('#mini-play').innerHTML = playIcon;
  $('#p-play').innerHTML = playIcon;
  $('#mini-back').textContent = `↺${st.skipBack}`;
  $('#p-back').innerHTML = `↺<small>${st.skipBack}</small>`;
  $('#p-fwd').innerHTML = `↻<small>${st.skipForward}</small>`;
  const ch = st.chapter;
  $('#mini-sub').textContent = (ch ? ch.title + ' · ' : '') + `${human((st.duration - st.time) / st.rate)} left`;
  $('#mini-bar').style.width = (st.duration ? (st.time / st.duration) * 100 : 0) + '%';
  $('#p-chapter').textContent = ch?.title || md.title;
  const start = ch ? ch.start : 0;
  const end = ch ? ch.end : st.duration;
  if (!scrubbing) {
    $('#p-scrub').value = end > start ? Math.round(((st.time - start) / (end - start)) * 1000) : 0;
    $('#p-elapsed').textContent = clock(st.time - start);
    $('#p-remaining').textContent = '-' + clock((end - st.time) / st.rate);
  }
  $('#p-total').textContent = `${human((st.duration - st.time) / st.rate)} left in book · ${Math.round((st.time / (st.duration || 1)) * 100)}%${st.offline ? ' · playing downloaded copy' : ''}`;
  $('#p-speed-val').textContent = st.rate.toFixed(st.rate * 10 % 1 ? 2 : 1) + '×';
  $('#p-sleep-val').textContent = !st.sleep ? 'Off' : st.sleep.type === 'chapter' ? 'Chapter' : clock(st.sleep.remaining / 1000);
  $('#p-sleep').classList.toggle('on', !!st.sleep);
  const err = $('#p-error');
  err.hidden = !st.error;
  err.textContent = st.error || '';
}

function openPlayer() { $('#player').hidden = false; document.body.classList.add('noscroll'); renderPlayerUI(); }
function closePlayer() { $('#player').hidden = true; document.body.classList.remove('noscroll'); }

function openSheet(title, html, onClick) {
  $('#sheet-title').textContent = title;
  $('#sheet-body').innerHTML = html;
  $('#sheet').hidden = false;
  $('#sheet-backdrop').hidden = false;
  $('#sheet-body').onclick = (e) => { if (onClick(e) !== false) {} };
}
function closeSheet() { $('#sheet').hidden = true; $('#sheet-backdrop').hidden = true; }

function speedSheet() {
  const st = player.state();
  const presets = [0.8, 1, 1.1, 1.2, 1.25, 1.3, 1.5, 1.75, 2, 2.5, 3];
  openSheet('Playback speed', `
    <div class="speed-big" id="speed-val">${st.rate.toFixed(2)}×</div>
    <div class="row center">
      <button class="btn" data-d="-0.05">−</button>
      <input type="range" id="speed-range" min="0.5" max="3" step="0.05" value="${st.rate}">
      <button class="btn" data-d="0.05">+</button>
    </div>
    <div class="chips">${presets.map((r) => `<button class="chip ${r === st.rate ? 'on' : ''}" data-r="${r}">${r}×</button>`).join('')}</div>
  `, (e) => {
    const r = e.target.dataset.r, d = e.target.dataset.d;
    if (r) { player.setRate(+r); closeSheet(); }
    if (d) { const v = Math.min(3, Math.max(0.5, player.state().rate + +d)); player.setRate(v); $('#speed-val').textContent = v.toFixed(2) + '×'; $('#speed-range').value = v; }
  });
  $('#speed-range').oninput = (e) => { player.setRate(+e.target.value); $('#speed-val').textContent = (+e.target.value).toFixed(2) + '×'; };
}

function sleepSheet() {
  const opts = [5, 10, 15, 20, 30, 45, 60, 90];
  const st = player.state();
  openSheet('Sleep timer', `
    <div class="chips">
      ${opts.map((m) => `<button class="chip" data-m="${m}">${m} min</button>`).join('')}
      <button class="chip" data-m="chapter">End of chapter</button>
      ${st.sleep ? `<button class="chip danger" data-m="off">Turn off</button>` : ''}
    </div>`, (e) => {
    const m = e.target.dataset.m;
    if (!m) return;
    player.setSleep(m === 'off' ? null : m === 'chapter' ? 'chapter' : +m);
    toast(m === 'off' ? 'Sleep timer off' : m === 'chapter' ? 'Stopping at end of chapter' : `Stopping in ${m} minutes`);
    closeSheet();
  });
}

function chaptersSheet() {
  const st = player.state();
  const chs = st.item?.media.chapters || [];
  openSheet('Chapters', chs.length ? `<ol class="chapters">${chs.map((c) => `
    <li data-start="${c.start}" class="${st.chapter?.id === c.id ? 'current' : ''}"><span class="ellipsis">${esc(c.title)}</span><span class="small muted">${clock(c.end - c.start)}</span></li>`).join('')}</ol>`
    : '<p class="muted">This book has no chapters.</p>', (e) => {
    const li = e.target.closest('li[data-start]');
    if (li) { player.seek(+li.dataset.start); closeSheet(); }
  });
  $('#sheet .current')?.scrollIntoView({ block: 'center' });
}

function wirePlayer() {
  $('#mini').addEventListener('click', (e) => {
    if (e.target.closest('#mini-play')) return player.toggle();
    if (e.target.closest('#mini-back')) return player.back();
    openPlayer();
  });
  $('#player-close').onclick = closePlayer;
  $('#p-open-item').onclick = () => { closePlayer(); location.hash = '#/item/' + player.currentItem().id; };
  $('#p-play').onclick = () => player.toggle();
  $('#p-back').onclick = () => player.back();
  $('#p-fwd').onclick = () => player.forward();
  $('#p-prev').onclick = () => player.prevChapter();
  $('#p-next').onclick = () => player.nextChapter();
  $('#p-speed').onclick = speedSheet;
  $('#p-sleep').onclick = sleepSheet;
  $('#p-chapters').onclick = chaptersSheet;
  $('#sheet-backdrop').onclick = closeSheet;
  const scrub = $('#p-scrub');
  const chBounds = () => { const st = player.state(); return st.chapter ? [st.chapter.start, st.chapter.end] : [0, st.duration]; };
  scrub.addEventListener('input', () => {
    scrubbing = true;
    const [s, e] = chBounds();
    const t = s + (scrub.value / 1000) * (e - s);
    $('#p-elapsed').textContent = clock(t - s);
    $('#p-remaining').textContent = '-' + clock(e - t);
  });
  scrub.addEventListener('change', async () => {
    const [s, e] = chBounds();
    await player.seek(s + (scrub.value / 1000) * (e - s));
    scrubbing = false;
  });
  // Swipe down to close the full player.
  let y0 = null;
  $('#player').addEventListener('touchstart', (e) => { if (!e.target.closest('input')) y0 = e.touches[0].clientY; }, { passive: true });
  $('#player').addEventListener('touchend', (e) => { if (y0 != null && e.changedTouches[0].clientY - y0 > 120) closePlayer(); y0 = null; });
  let raf = 0;
  player.events.addEventListener('state', () => {
    if (raf) return;
    raf = requestAnimationFrame(() => { raf = 0; renderPlayerUI(); });
  });
}

// ---------- sync indicator ----------
async function updateSyncDot() {
  const n = await sync.pendingCount();
  const dot = $('#sync-dot');
  dot.className = 'sync-dot ' + (!navigator.onLine ? 'off' : n ? 'pending' : 'ok');
  dot.title = !navigator.onLine ? 'Offline' : n ? `${n} waiting to sync` : 'All synced';
}

// ---------- login ----------
function showLogin() {
  $('#app').hidden = true;
  $('#player').hidden = true;
  $('#login').hidden = false;
}

async function startApp() {
  $('#login').hidden = true;
  $('#app').hidden = false;
  await loadLibraryCache();
  route();
  if (navigator.onLine) backgroundRefresh();
  const lastId = await db.kv.get('lastItemId');
  if (lastId && !player.currentItem()) {
    const it = await db.get('items', lastId);
    if (it) player.load(it).catch(() => {});
  }
}

async function backgroundRefresh() {
  try {
    await sync.flush();
    await sync.pullServerProgress();
    if (!library.items.length || Date.now() - library.loadedAt > 30 * 60 * 1000) {
      await refreshLibrary();
      if (currentRoute === 'home' || currentRoute === 'library') route();
    } else if (currentRoute === 'home') route();
    await sync.pruneSessions();
  } catch (e) {
    if (e instanceof API.AuthError) { toast(e.message); await API.logout(); showLogin(); }
    else console.warn(e);
  }
  updateSyncDot();
}

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const err = $('#login-error');
  err.hidden = true;
  const btn = f.querySelector('button');
  btn.disabled = true; btn.textContent = 'Signing in…';
  try {
    await API.login(f.server.value, f.username.value.trim(), f.password.value);
    await db.kv.set('lastServer', f.server.value);
    f.password.value = '';
    location.hash = '#/home';
    await startApp();
  } catch (ex) {
    err.textContent = ex.message;
    err.hidden = false;
  } finally {
    btn.disabled = false; btn.textContent = 'Sign in';
  }
});

// ---------- boot ----------
async function boot() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  await player.loadPrefs();
  wirePlayer();
  const lastServer = await db.kv.get('lastServer');
  if (lastServer) $('#login-form').server.value = lastServer;
  const setOnline = () => {
    $('#offline-banner').hidden = navigator.onLine;
    updateSyncDot();
    if (navigator.onLine && API.getAuth()) backgroundRefresh();
  };
  window.addEventListener('online', setOnline);
  window.addEventListener('offline', setOnline);
  $('#offline-banner').hidden = navigator.onLine;
  window.addEventListener('hashchange', route);
  $('#back-btn').onclick = () => history.length > 1 ? history.back() : (location.hash = '#/home');
  sync.events.addEventListener('synced', updateSyncDot);
  sync.events.addEventListener('sessions', updateSyncDot);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && API.getAuth() && navigator.onLine) {
      API.ensureFreshToken(15 * 60 * 1000).catch(() => {});
      backgroundRefresh();
    }
  });
  // Keep the access token fresh so a paused book can always resume.
  setInterval(() => { if (API.getAuth() && navigator.onLine) API.ensureFreshToken(15 * 60 * 1000).catch(() => {}); }, 5 * 60 * 1000);

  if (await API.loadAuth()) await startApp();
  else showLogin();
}

boot();
