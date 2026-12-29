import * as db from './db.js';
import * as API from './api.js';
import * as sync from './sync.js';
import * as player from './player.js';
import * as downloads from './downloads.js';
import * as shelves from './shelves.js';
import * as goodreads from './goodreads.js';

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
  const thumb = img.classList.contains('thumb');
  ph.className = (thumb ? 'thumb ' : '') + 'cover-ph' + (img.classList.contains('big') ? ' big' : '');
  ph.textContent = thumb ? '🎧' : title || '🎧';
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
  wishlist: renderWishlist,
  series: (id) => renderShelf('series', id),
  collection: (id) => renderShelf('collection', id),
  playlist: (id) => renderShelf('playlist', id),
  log: renderLog,
  settings: renderSettings,
};
let currentRoute = '';

async function route() {
  if (!API.getAuth()) return showLogin();
  const [name, arg] = (location.hash.replace(/^#\/?/, '') || 'home').split('/');
  const fn = routes[name] || renderHome;
  currentRoute = name;
  closeSheet();
  const tab = ['series', 'collection', 'playlist'].includes(name) ? 'library' : name;
  document.querySelectorAll('.tabbar a').forEach((a) => a.classList.toggle('active', a.dataset.tab === tab));
  $('#back-btn').hidden = !['item', 'series', 'collection', 'playlist'].includes(name) && !(name === 'log' && arg);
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
let redrawBooks = null;
let libView = 'books';
let libs = [];
const LIB_VIEWS = [['books', 'Books'], ['series', 'Series'], ['collections', 'Collections'], ['playlists', 'Playlists']];

async function switchLibrary(id) {
  if (id === API.getAuth().libraryId) return;
  await API.setLibrary(id);
  library = { id: null, name: '', items: [], loadedAt: 0 };
  await loadLibraryCache();
  if (!library.items.length && navigator.onLine) { try { await refreshLibrary(); } catch (e) { console.warn(e); } }
}

let progMap = new Map();
async function loadProgMap() { progMap = new Map((await sync.allProgress()).map((p) => [p.libraryItemId, p])); }

function bookRow(b, { extra = '', index = null } = {}) {
  const p = progMap.get(b.id);
  const pct = p?.isFinished ? 1 : p?.progress || 0;
  const status = p?.isFinished ? '✓ Finished' : p?.currentTime > 5 ? `${human((p.duration || b.duration) - p.currentTime)} left` : human(b.duration);
  return `<li class="book-row" data-id="${b.id}">
    <a href="#/item/${b.id}" class="book-row-main">
      ${index != null ? `<span class="row-index muted small">${index}</span>` : ''}
      ${coverImg(b.id, 'thumb', 160)}
      <span class="book-row-text">
        <span class="ellipsis b">${esc(b.title)}</span>
        <span class="ellipsis small muted">${esc(b.author)}</span>
        <span class="small muted">${status}</span>
        ${pct > 0 && pct < 1 ? `<span class="pbar thin"><span style="width:${Math.round(pct * 100)}%"></span></span>` : ''}
      </span>
    </a>${extra}</li>`;
}

function mosaic(books) {
  const ids = books.slice(0, 4).map((b) => b.id);
  if (!ids.length) return `<div class="cover-ph">Empty</div>`;
  if (ids.length < 4) return coverImg(ids[0], 'cover', 300);
  return `<div class="mosaic">${ids.map((id) => coverImg(id, '', 150)).join('')}</div>`;
}

async function renderLibrary(view) {
  if (view && LIB_VIEWS.some(([v]) => v === view)) libView = view;
  const el = $('#view');
  if (!libs.length) libs = (await shelves.libraries()).filter((l) => l.mediaType !== 'podcast');
  const a = API.getAuth();
  setTitle(library.name || 'Library');
  el.innerHTML = `
    ${libs.length > 1 ? `<div class="seg libs">${libs.map((l) => `<button class="seg-btn ${l.id === a.libraryId ? 'on' : ''}" data-lib="${l.id}">${esc(l.name)}</button>`).join('')}</div>` : ''}
    <div class="chips-row">${LIB_VIEWS.map(([v, label]) => `<a class="chip ${v === libView ? 'on' : ''}" href="#/library/${v}">${label}</a>`).join('')}</div>
    <div id="lib-body"></div>`;
  el.querySelectorAll('[data-lib]').forEach((b) => (b.onclick = async () => {
    el.querySelectorAll('[data-lib]').forEach((x) => x.classList.toggle('on', x === b));
    $('#lib-body').innerHTML = `<div class="empty muted">Loading…</div>`;
    await switchLibrary(b.dataset.lib);
    if (currentRoute === 'library') renderLibrary(libView);
  }));
  await loadProgMap();
  const body = $('#lib-body');
  if (libView === 'books') return drawBooks(body);
  return drawShelfList(body, libView);
}

async function drawBooks(body) {
  body.innerHTML = `
    <div class="searchbar">
      <input id="lib-search" type="search" placeholder="Search title, author, series, narrator" value="${esc(libQuery)}" autocorrect="off">
      <select id="lib-sort">
        <option value="title">Title</option>
        <option value="author">Author</option>
        <option value="added">Recently added</option>
        <option value="played">Recently played</option>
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
    else if (libSort === 'played') {
      // Last time each book's progress moved, here or on another device. Books
      // never started keep their title order at the end.
      const last = (i) => { const p = progMap.get(i.id); return p && (p.isFinished || p.currentTime > 0) ? p.updatedAt || 0 : 0; };
      list.sort((a, b) => last(b) - last(a));
    }
    if (!$('#lib-count')) return;
    $('#lib-count').textContent = library.items.length
      ? `${list.length} of ${library.items.length} books`
      : navigator.onLine ? 'Loading library…' : 'Library not loaded yet. Connect once to load it.';
    $('#lib-grid').innerHTML = list.slice(0, 300).map((i) => {
      const p = progMap.get(i.id);
      const pct = p?.isFinished ? 1 : p?.progress || 0;
      return `<a class="card-book" href="#/item/${i.id}">
        ${coverImg(i.id, 'cover', 300)}
        ${pct > 0 ? `<div class="pbar"><div style="width:${Math.round(pct * 100)}%"></div></div>` : ''}
        <div class="ellipsis small b">${esc(i.title)}</div>
        <div class="ellipsis small muted">${esc(i.author)}</div>
      </a>`;
    }).join('') + (list.length > 300 ? `<p class="muted small pad">Showing the first 300. Search to narrow it down.</p>` : '');
  };
  draw();
  redrawBooks = draw;
  $('#lib-search').addEventListener('input', (e) => { libQuery = e.target.value; draw(); });
  $('#lib-sort').addEventListener('change', (e) => { libSort = e.target.value; draw(); });
  if (navigator.onLine && Date.now() - library.loadedAt > 5 * 60 * 1000) {
    try { await refreshLibrary(); if (currentRoute === 'library' && libView === 'books') { setTitle(library.name || 'Library'); draw(); } } catch (e) { console.warn(e); }
  }
}

const SHELF = {
  series: { load: shelves.series, empty: 'No series in this library.', single: 'series' },
  collections: { load: shelves.collections, empty: 'No collections yet. Collections are shared with everyone who uses this library.', single: 'collection' },
  playlists: { load: shelves.playlists, empty: 'No playlists yet. Playlists are private to you.', single: 'playlist' },
};

async function drawShelfList(body, kind) {
  const libId = API.getAuth().libraryId;
  body.innerHTML = `<div class="empty muted">Loading…</div>`;
  const list = await SHELF[kind].load(libId);
  if (currentRoute !== 'library' || libView !== kind) return;
  const canMake = kind === 'playlists' || (kind === 'collections' && (await shelves.canEditCollections()));
  const noPerm = kind === 'collections' && !canMake;
  body.innerHTML = `
    ${canMake ? `<div class="pad"><button class="btn wide" id="new-shelf">＋ New ${kind === 'playlists' ? 'playlist' : 'collection'}</button></div>` : ''}
    ${noPerm ? `<p class="small muted pad">Collections are shared with everyone, so Audiobookshelf only lets accounts with the “Can Update” permission create or change them. The server admin can turn that on for you under Settings → Users. Playlists work for everyone.</p>` : ''}
    ${list.length ? `<div class="grid">${list.map((x) => {
      const done = x.books.filter((b) => progMap.get(b.id)?.isFinished).length;
      return `<a class="card-book" href="#/${SHELF[kind].single}/${x.id}">
        ${mosaic(x.books)}
        <div class="ellipsis small b">${esc(x.name)}</div>
        <div class="ellipsis small muted">${x.books.length} book${x.books.length === 1 ? '' : 's'}${done ? ` · ${done} done` : ''}</div>
      </a>`;
    }).join('')}</div>` : `<p class="muted pad">${SHELF[kind].empty}</p>`}`;
  const nb = $('#new-shelf');
  if (nb) nb.onclick = async () => {
    if (!navigator.onLine) return toast('You need to be online to do this.');
    const name = prompt(kind === 'playlists' ? 'Playlist name' : 'Collection name');
    if (!name?.trim()) return;
    // The server won't create an empty collection, so pick its books first.
    const ids = await pickBooks(`Add books to “${name.trim()}”`, kind === 'collections');
    if (!ids) return;
    try {
      const made = kind === 'playlists' ? await shelves.createPlaylist(libId, name.trim(), ids) : await shelves.createCollection(libId, name.trim(), ids);
      toast(`Created “${name.trim()}” with ${ids.length} book${ids.length === 1 ? '' : 's'}`);
      if (made?.id) location.hash = `#/${SHELF[kind].single}/${made.id}`; else renderLibrary(kind);
    } catch (e) { toast(e.message); }
  };
}

// Sheet for choosing books from the current library. Resolves to an array of
// ids, or null if cancelled. With `required`, at least one must be picked.
function pickBooks(title, required) {
  return new Promise((resolve) => {
    const chosen = new Set();
    let done = false;
    const finish = (v) => { if (done) return; done = true; $('#sheet-backdrop').onclick = closeSheet; closeSheet(); resolve(v); };
    openSheet(title, `
      <input id="pick-q" type="search" placeholder="Search this library" autocorrect="off" class="wide-input">
      <ul class="check-list pick" id="pick-list"></ul>
      <div class="sheet-actions">
        <button class="btn" id="pick-cancel">Cancel</button>
        <button class="btn primary" id="pick-done">${required ? 'Create' : 'Create'} <span id="pick-n"></span></button>
      </div>`, () => {});
    const draw = () => {
      const q = $('#pick-q').value.toLowerCase().trim();
      const list = library.items.filter((i) => !q || `${i.title} ${i.author} ${i.series}`.toLowerCase().includes(q)).slice(0, 200);
      $('#pick-list').innerHTML = list.map((i) => `<li class="check-row ${chosen.has(i.id) ? 'on' : ''}" data-pick="${i.id}"><span class="check">${chosen.has(i.id) ? '✓' : ''}</span><span class="ellipsis">${esc(i.title)}<br><span class="small muted">${esc(i.author)}</span></span></li>`).join('') || '<p class="muted small">No matches.</p>';
      $('#pick-n').textContent = chosen.size ? `(${chosen.size})` : '';
      $('#pick-done').disabled = required && !chosen.size;
    };
    draw();
    $('#pick-q').oninput = draw;
    $('#pick-list').onclick = (e) => {
      const li = e.target.closest('[data-pick]');
      if (!li) return;
      chosen.has(li.dataset.pick) ? chosen.delete(li.dataset.pick) : chosen.add(li.dataset.pick);
      draw();
    };
    $('#pick-cancel').onclick = () => finish(null);
    $('#pick-done').onclick = () => finish([...chosen]);
    $('#sheet-backdrop').onclick = () => finish(null);
  });
}

// Series / collection / playlist page
async function renderShelf(kind, id) {
  const libId = API.getAuth().libraryId;
  const listKind = kind === 'series' ? 'series' : kind + 's';
  const view = $('#view');
  view.innerHTML = `<div class="empty muted">Loading…</div>`;
  await loadProgMap();
  let shelf = (await SHELF[listKind].load(libId)).find((x) => x.id === id);
  if (currentRoute !== kind) return;
  if (!shelf) { setTitle(''); view.innerHTML = `<div class="empty muted">Not found. It may be in another library or was deleted.</div>`; return; }
  setTitle(shelf.name);
  const canEdit = kind === 'playlist' || (kind === 'collection' && (await shelves.canEditCollections()));
  const total = shelf.books.reduce((n, b) => n + (b.duration || 0), 0);
  const next = shelf.books.find((b) => !progMap.get(b.id)?.isFinished) || shelf.books[0];
  const nextP = next && progMap.get(next.id);
  view.innerHTML = `
    <div class="shelf-head">
      <div class="small muted">${kind === 'series' ? 'Series' : kind === 'collection' ? 'Collection · shared' : 'Playlist · private'} · ${shelf.books.length} book${shelf.books.length === 1 ? '' : 's'} · ${human(total)}</div>
      ${shelf.description ? `<p class="small">${esc(shelf.description)}</p>` : ''}
      ${next ? `<button class="btn primary wide" id="shelf-play">▶︎ ${nextP?.currentTime > 5 && !nextP.isFinished ? 'Resume' : 'Play'} ${esc(next.title)}</button>` : ''}
      ${canEdit ? `<div class="row wrap"><button class="btn small" id="shelf-edit">${kind === 'playlist' ? 'Edit / reorder' : 'Edit'}</button><button class="btn small" id="shelf-rename">Rename</button><button class="btn small danger" id="shelf-delete">Delete</button></div>` : ''}
    </div>
    <ol class="book-list ${kind === 'playlist' ? 'numbered' : ''}" id="shelf-list"></ol>`;
  let editing = false;
  const drawList = () => {
    $('#shelf-list').innerHTML = shelf.books.map((b, i) => bookRow(b, {
      index: kind === 'series' ? null : null,
      extra: editing ? `<span class="row-tools">${kind === 'playlist' ? `<button class="icon-btn" data-up="${i}" aria-label="Move up">↑</button><button class="icon-btn" data-down="${i}" aria-label="Move down">↓</button>` : ''}<button class="icon-btn danger" data-rm="${b.id}" aria-label="Remove">✕</button></span>` : '',
    })).join('') || `<p class="muted pad">No books yet. Open a book and tap “Add to…”.</p>`;
  };
  drawList();
  const queueFor = () => kind === 'playlist' || kind === 'series' ? { name: shelf.name, ids: shelf.books.map((b) => b.id), load: (bid) => getItem(bid) } : null;
  const sp = $('#shelf-play');
  if (sp) sp.onclick = async () => {
    const it = await getItem(next.id);
    const p = progMap.get(next.id);
    await player.load(it, { startTime: p?.isFinished ? 0 : null, autoplay: true, queue: queueFor() });
  };
  if (!canEdit) return;
  $('#shelf-edit').onclick = () => { editing = !editing; $('#shelf-edit').textContent = editing ? 'Done' : kind === 'playlist' ? 'Edit / reorder' : 'Edit'; drawList(); };
  $('#shelf-rename').onclick = async () => {
    const name = prompt('New name', shelf.name);
    if (!name?.trim() || name === shelf.name) return;
    try { kind === 'playlist' ? await shelves.renamePlaylist(id, name.trim()) : await shelves.renameCollection(id, name.trim()); shelf.name = name.trim(); setTitle(shelf.name); } catch (e) { toast(e.message); }
  };
  $('#shelf-delete').onclick = async () => {
    if (!confirm(`Delete “${shelf.name}”? The books stay in the library.${kind === 'collection' ? ' This removes it for everyone.' : ''}`)) return;
    try { kind === 'playlist' ? await shelves.deletePlaylist(id) : await shelves.deleteCollection(id); location.hash = `#/library/${listKind}`; } catch (e) { toast(e.message); }
  };
  $('#shelf-list').onclick = async (e) => {
    const rm = e.target.closest('[data-rm]'), up = e.target.closest('[data-up]'), down = e.target.closest('[data-down]');
    if (!rm && !up && !down) return;
    e.preventDefault();
    try {
      if (rm) {
        if (kind === 'playlist' && shelf.books.length === 1 && !confirm('Removing the last book deletes the playlist. Continue?')) return;
        kind === 'playlist' ? await shelves.removeFromPlaylist(id, rm.dataset.rm) : await shelves.removeFromCollection(id, rm.dataset.rm);
        shelf.books = shelf.books.filter((b) => b.id !== rm.dataset.rm);
        if (!shelf.books.length && kind === 'playlist') { location.hash = '#/library/playlists'; return; }
      } else {
        const i = +(up ? up.dataset.up : down.dataset.down);
        const j = up ? i - 1 : i + 1;
        if (j < 0 || j >= shelf.books.length) return;
        [shelf.books[i], shelf.books[j]] = [shelf.books[j], shelf.books[i]];
        drawList();
        await shelves.reorderPlaylist(id, shelf.books.map((b) => b.id));
      }
      drawList();
    } catch (err) { toast(navigator.onLine ? err.message : 'You need to be online to change this.'); }
  };
}

// Add the current book to playlists / collections
async function addToSheet(item) {
  const libId = item.libraryId;
  openSheet('Add to…', `<div class="empty muted">Loading…</div>`, () => {});
  const [pls, cols, canCol] = await Promise.all([shelves.playlists(libId), shelves.collections(libId), shelves.canEditCollections()]);
  const row = (kind, x) => {
    const has = x.books.some((b) => b.id === item.id);
    return `<li data-kind="${kind}" data-id="${x.id}" data-has="${has ? 1 : 0}" class="check-row ${has ? 'on' : ''}"><span class="check">${has ? '✓' : ''}</span><span class="ellipsis">${esc(x.name)}</span><span class="small muted">${x.books.length}</span></li>`;
  };
  $('#sheet-body').innerHTML = `
    <h3 class="sheet-sub">Playlists <span class="small muted">private to you</span></h3>
    <ul class="check-list">${pls.map((x) => row('playlist', x)).join('')}<li class="check-row new" data-new="playlist"><span class="check">＋</span><span>New playlist</span></li></ul>
    ${canCol ? `<h3 class="sheet-sub">Collections <span class="small muted">shared</span></h3>
    <ul class="check-list">${cols.map((x) => row('collection', x)).join('')}<li class="check-row new" data-new="collection"><span class="check">＋</span><span>New collection</span></li></ul>` : cols.length ? `<p class="small muted">Only users allowed to edit can change collections.</p>` : ''}`;
  $('#sheet-body').onclick = async (e) => {
    const li = e.target.closest('li');
    if (!li) return;
    if (!navigator.onLine) return toast('You need to be online to change this.');
    try {
      if (li.dataset.new) {
        const name = prompt(li.dataset.new === 'playlist' ? 'Playlist name' : 'Collection name');
        if (!name?.trim()) return;
        if (li.dataset.new === 'playlist') await shelves.createPlaylist(libId, name.trim(), [item.id]);
        else await shelves.createCollection(libId, name.trim(), [item.id]);
        toast(`Added to “${name.trim()}”`);
        closeSheet();
        return;
      }
      const { kind, id } = li.dataset;
      const has = li.dataset.has === '1';
      if (kind === 'playlist') has ? await shelves.removeFromPlaylist(id, item.id) : await shelves.addToPlaylist(id, item.id);
      else has ? await shelves.removeFromCollection(id, item.id) : await shelves.addToCollection(id, item.id);
      li.dataset.has = has ? '0' : '1';
      li.classList.toggle('on', !has);
      li.querySelector('.check').textContent = has ? '' : '✓';
      const n = li.querySelector('.muted'); n.textContent = +n.textContent + (has ? -1 : 1);
    } catch (err) { toast(err.message); }
  };
}

// ---------- WISH LIST ----------
async function renderWishlist() {
  setTitle('Wish list');
  if (!libs.length) libs = (await shelves.libraries()).filter((l) => l.mediaType !== 'podcast');
  const body = $('#view');
  body.innerHTML = `<p class="small muted pad">Books you want to listen to. Saved to your account, so it follows you to other devices.</p><div id="wish-body"></div>`;
  return drawWishlist($('#wish-body'));
}

async function drawWishlist(body) {
  body.innerHTML = `
    <form id="wish-search" class="searchbar">
      <input name="q" type="search" placeholder="Find a book on Audible to add" autocorrect="off" enterkeyhint="search">
      <button class="btn" type="submit">Search</button>
    </form>
    <div id="wish-results"></div>
    <div id="wish-list"><div class="empty muted">Loading…</div></div>`;
  let entries = await shelves.wishlist();
  // Every library you can see, to spot wish-list books that have arrived.
  const owned = new Map();
  for (const l of libs) {
    const c = await db.kv.get('library:' + l.id);
    for (const i of c?.items || []) owned.set(shelves.normTitle(i.title), i.id);
  }
  const ownedId = (e) => e.itemId || owned.get(shelves.normTitle(e.title)) || null;
  const draw = () => {
    if (!$('#wish-list')) return;
    $('#wish-list').innerHTML = entries.length ? `<ul class="book-list">${entries.map((e) => {
      const have = ownedId(e);
      return `<li class="book-row wish" data-wid="${e.id}">
        <div class="book-row-main">
          ${e.cover ? `<img class="thumb" src="${esc(e.cover)}" alt="" loading="lazy" onerror="this.style.visibility='hidden'">` : have ? coverImg(have, 'thumb', 160) : `<div class="thumb cover-ph">📖</div>`}
          <span class="book-row-text">
            <span class="b wrap2">${esc(e.title)}</span>
            <span class="ellipsis small muted">${esc(e.author)}${e.narrator ? ' · ' + esc(e.narrator) : ''}</span>
            ${e.series ? `<span class="ellipsis small muted">${esc(e.series)}</span>` : ''}
            ${e.note ? `<span class="small note">“${esc(e.note)}”</span>` : ''}
            <span class="row wrap tight">
              ${have ? `<a class="tag ok" href="#/item/${have}">${e.itemId ? 'In your library' : 'Now in your library'} ›</a>` : `<span class="tag">Not owned</span>`}
              ${e.asin ? `<a class="tag" href="https://www.audible.com/pd/${encodeURIComponent(e.asin)}" target="_blank" rel="noopener">Audible ↗</a>` : ''}
              <a class="tag" data-gr="${e.id}" href="${goodreads.link(e)}" target="_blank" rel="noopener">Goodreads ↗</a>
            </span>
          </span>
        </div>
        <span class="row-tools col"><button class="icon-btn small-text" data-note="${e.id}" aria-label="Edit note">✎</button><button class="icon-btn danger" data-wrm="${e.id}" aria-label="Remove">✕</button></span>
      </li>`;
    }).join('')}</ul>` : `<p class="muted pad">Your wish list is empty. Search above for books you don't own yet, or tap “Want to read” on a book in your library.</p>`;
    goodreads.upgradeLinks($('#wish-list'), (wid) => entries.find((x) => x.id === wid));
  };
  draw();
  $('#wish-list').onclick = async (e) => {
    const rm = e.target.closest('[data-wrm]'), note = e.target.closest('[data-note]');
    if (rm && confirm('Remove from wish list?')) { entries = await shelves.removeWish(rm.dataset.wrm); draw(); }
    if (note) {
      const cur = entries.find((x) => x.id === note.dataset.note);
      const n = prompt('Note (who recommended it, why…)', cur?.note || '');
      if (n !== null) { entries = await shelves.updateWish(cur.id, { note: n }); draw(); }
    }
  };
  let results = [];
  $('#wish-search').onsubmit = async (e) => {
    e.preventDefault();
    const q = e.target.q.value.trim();
    if (!q) return;
    if (!navigator.onLine) return toast("Search needs a connection. You're offline.");
    const box = $('#wish-results');
    box.innerHTML = `<div class="empty muted">Searching…</div>`;
    try { results = await shelves.searchAudible(q); } catch (err) { box.innerHTML = `<p class="error pad">${esc(err.message)}</p>`; return; }
    box.innerHTML = `
      <div class="row pad between"><span class="small muted">${results.length} results from Audible</span><button class="btn small" id="wish-close">Close</button></div>
      <ul class="book-list results">${results.map((r, i) => {
        const already = entries.some((x) => (r.asin && x.asin === r.asin) || shelves.normTitle(x.title) === shelves.normTitle(r.title));
        const have = owned.get(shelves.normTitle(r.title));
        return `<li class="book-row">
          <div class="book-row-main">
            ${r.cover ? `<img class="thumb" src="${esc(r.cover)}" alt="" loading="lazy" onerror="this.style.visibility='hidden'">` : `<div class="thumb cover-ph">📖</div>`}
            <span class="book-row-text">
              <span class="b wrap2">${esc(r.title)}</span>
              <span class="ellipsis small muted">${esc(r.author || '')}${r.narrator ? ' · ' + esc(r.narrator) : ''}</span>
              <span class="ellipsis small muted">${[r.series, r.year, r.duration ? human(r.duration * 60) : ''].filter(Boolean).map(esc).join(' · ')}</span>
              ${have ? `<a class="tag ok" href="#/item/${have}">In your library ›</a>` : ''}
            </span>
          </div>
          <button class="btn small" data-add="${i}" ${already ? 'disabled' : ''}>${already ? 'Added' : '＋ Add'}</button>
        </li>`;
      }).join('')}</ul>`;
    $('#wish-close').onclick = () => { box.innerHTML = ''; };
    box.querySelectorAll('[data-add]').forEach((b) => (b.onclick = async () => {
      b.disabled = true; b.textContent = 'Added';
      entries = await shelves.addWish(results[+b.dataset.add]);
      draw();
    }));
  };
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
  const grBook = { title: md.title, author: md.authorName };
  let grDirect = null;
  goodreads.directLink(grBook).then((url) => {
    grDirect = url;
    const a = [...view.querySelectorAll('a.gr')].find((x) => x.dataset.gr === id);
    if (url && a) a.href = url;
  });
  const draw = async () => {
    const p = await sync.getProgress(id);
    const dl = await downloads.getState(id);
    const wish = await shelves.wishForItem(id);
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
          <a class="tag gr" data-gr="${id}" href="${grDirect || goodreads.link(grBook)}" target="_blank" rel="noopener">Goodreads ↗</a>
        </div>
      </div>
      <div class="pbar big"><div style="width:${Math.round(pct * 100)}%"></div></div>
      <div class="small muted pad-s">${p?.isFinished ? 'Finished' : p?.currentTime ? `${clock(p.currentTime)} of ${clock(item.media.duration)} · ${human(item.media.duration - p.currentTime)} left` : 'Not started'}</div>
      <div class="actions">
        <button class="btn primary wide" data-act="play">${isCur && st.playing ? '❚❚ Pause' : p?.currentTime && !p.isFinished ? '▶︎ Resume' : '▶︎ Play'}</button>
        ${dlHtml}
        <div class="row two">
          <button class="btn" data-act="addto">＋ Add to…</button>
          <button class="btn ${wish ? 'on' : ''}" data-act="wish">${wish ? '♥ Want to read' : '♡ Want to read'}</button>
        </div>
        <button class="btn" data-act="finish">${p?.isFinished ? 'Mark as not finished' : 'Mark as finished'}</button>
        <a class="btn" href="#/log/${id}">Listening log ›</a>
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
    } else if (act === 'addto') {
      return addToSheet(item);
    } else if (act === 'wish') {
      const w = await shelves.wishForItem(id);
      if (w) { await shelves.removeWish(w.id); toast('Removed from wish list'); }
      else {
        await shelves.addWish({ title: md.title, author: md.authorName, narrator: md.narratorName, series: md.seriesName, asin: md.asin, itemId: id });
        toast('Added to your wish list');
      }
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
// The whole log, or one book's when opened from its page.
async function renderLog(itemId) {
  setTitle('Listening log');
  const view = $('#view');
  view.innerHTML = `<div class="empty muted">Loading…</div>`;
  const hash = location.hash;
  const { sessions, online } = itemId ? await sync.itemLog(itemId) : await sync.listeningLog();
  if (location.hash !== hash) return;
  const book = itemId && (libEntry(itemId)?.title || (await db.get('items', itemId))?.media.metadata.title || sessions[0]?.displayTitle || '');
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
    ${itemId ? `<h2 class="section">${esc(book)}</h2>` : ''}
    <div class="stats">
      ${itemId ? `<div><b>${human(sum(new Date(0)))}</b><span>Total listened</span></div>
      <div><b>${sessions.length}</b><span>Session${sessions.length === 1 ? '' : 's'}</span></div>` : `<div><b>${human(sum(startOfToday))}</b><span>Today</span></div>
      <div><b>${human(sum(startOfWeek))}</b><span>Last 7 days</span></div>`}
    </div>
    ${online ? '' : `<p class="small muted pad">${navigator.onLine ? "Couldn't reach the server" : 'Offline'}: showing sessions recorded on this phone only.</p>`}
    ${sessions.length ? [...groups.entries()].map(([day, list]) => `
      <h3 class="section">${esc(dayLabel(day))} <span class="muted small">${human(list.reduce((n, s) => n + (s.timeListening || 0), 0))}</span></h3>
      <ul class="log">${list.map((s) => `
        <li><a ${itemId ? '' : `href="#/item/${s.libraryItemId}"`}>
          ${itemId ? '' : `<div class="ellipsis b">${esc(s.displayTitle)}</div>`}
          <div class="small muted">${human(s.timeListening)} · ${clock(s.startTime)} → ${clock(s.currentTime)} · ${new Date(s.startedAt || s.updatedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</div>
          <div class="small muted">${esc(device(s))}${s._local ? (s._synced ? ' · synced' : ' · <span class="warn">waiting to sync</span>') : ''}</div>
        </a></li>`).join('')}</ul>`).join('') : `<div class="empty muted">${itemId ? 'No listening recorded for this book yet.' : 'No listening yet.'}</div>`}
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
  if (currentRoute !== 'settings') return;
  const opt = (vals, cur) => vals.map((v) => `<option value="${v}" ${v === cur ? 'selected' : ''}>${v}s</option>`).join('');
  $('#view').innerHTML = `
    <div class="group">
      <div class="row-item"><span>Signed in as</span><b>${esc(a.username)}</b></div>
      <div class="row-item"><span>Server</span><span class="small muted ellipsis">${esc(a.server)}</span></div>
      <div class="row-item"><span>Library</span><a href="#/library" class="muted">${esc(library.name || '')} · switch on the Library tab ›</a></div>
    </div>
    <div class="group">
      <h3>Sync</h3>
      <div class="row-item"><span>Waiting to sync</span><b>${pending}</b></div>
      <div class="row-item"><span>Last synced</span><span class="muted">${lastSync ? new Date(lastSync).toLocaleString() : 'Never'}</span></div>
      <button class="btn wide" id="sync-now">Sync now</button>
    </div>
    <div class="group">
      <h3>Player</h3>
      <p class="small muted">You can also change these from the player: tap Skip, or press and hold a skip button.</p>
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
      <h3>Goodreads</h3>
      <p class="small muted">Goodreads has no public API, so this works with files. On goodreads.com open <b>My Books → Import and export</b>.</p>
      <label class="btn wide file-btn">Import a Goodreads export…<input type="file" id="gr-import" accept=".csv,text/csv" hidden></label>
      <div id="gr-plan"></div>
      <button class="btn wide" id="gr-export">Export finished books and wish list for Goodreads</button>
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
  $('#view').querySelectorAll('[data-rm]').forEach((b) => (b.onclick = async () => {
    if (confirm('Remove this download?')) { await downloads.remove(b.dataset.rm); renderSettings(); }
  }));
  $('#gr-import').onchange = async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    const box = $('#gr-plan');
    box.innerHTML = `<p class="small muted">Reading ${esc(file.name)} and matching against your libraries…</p>`;
    let plan;
    try { plan = await goodreads.planImport(await file.text()); } catch (err) { box.innerHTML = `<p class="error">${esc(err.message)}</p>`; return; }
    const finishable = plan.toFinish.filter((f) => !f.started);
    const startedN = plan.toFinish.length - finishable.length;
    box.innerHTML = `
      <div class="gr-plan">
        <p class="small">${plan.total} books in the file.</p>
        <label class="row-item"><span><b>${plan.toWish.length}</b> want-to-read books to add to your wish list${plan.toWish.some((w) => w.itemId) ? ` (${plan.toWish.filter((w) => w.itemId).length} are already in a library)` : ''}</span><input type="checkbox" id="gr-wish" ${plan.toWish.length ? 'checked' : 'disabled'}></label>
        <label class="row-item"><span><b>${finishable.length}</b> books you've read on Goodreads to mark finished here${startedN ? `. ${startedN} you've started here are left alone` : ''}</span><input type="checkbox" id="gr-finish" ${finishable.length ? 'checked' : 'disabled'}></label>
        <p class="small muted">${plan.alreadyFinished} already finished here. ${plan.readNotOwned} read books aren't in your libraries.</p>
        ${finishable.length ? `<details class="small"><summary>Books that will be marked finished</summary><ul>${finishable.map((f) => `<li>${esc(f.title)} <span class="muted">· ${esc(f.author)}</span></li>`).join('')}</ul></details>` : ''}
        <div class="sheet-actions"><button class="btn" id="gr-cancel">Cancel</button><button class="btn primary" id="gr-apply" ${plan.toWish.length || finishable.length ? '' : 'disabled'}>Import</button></div>
      </div>`;
    $('#gr-cancel').onclick = () => (box.innerHTML = '');
    $('#gr-apply').onclick = async () => {
      if (!navigator.onLine) return toast('You need to be online to import.');
      $('#gr-apply').disabled = true; $('#gr-apply').textContent = 'Importing…';
      const r = await goodreads.applyImport(plan, { wish: $('#gr-wish').checked, finish: $('#gr-finish').checked });
      box.innerHTML = `<p class="small">Done: ${r.wishAdded} added to your wish list, ${r.finished} marked finished${r.failed ? `, ${r.failed} failed` : ''}.</p>`;
    };
  };
  $('#gr-export').onclick = async () => {
    const { csv, read, toRead } = await goodreads.buildExport();
    if (!read && !toRead) return toast('Nothing to export yet.');
    const file = new File([csv], 'audiobooks-for-goodreads.csv', { type: 'text/csv' });
    try {
      if (navigator.canShare?.({ files: [file] })) { await navigator.share({ files: [file], title: 'Goodreads import' }); }
      else {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(file); a.download = file.name; a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 10000);
      }
      toast(`${read} read and ${toRead} want-to-read books. Upload this file on Goodreads → Import and export.`, 5000);
    } catch (err) { if (err.name !== 'AbortError') toast(err.message); }
  };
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
  const playIcon = st.loading && st.wantPlaying ? '<span class="spinner"></span>' : st.playing || st.wantPlaying ? '❚❚' : '▶︎';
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
  $('#p-skip-val').textContent = `${st.skipBack} · ${st.skipForward}`;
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

function skipSheet() {
  const st = player.state();
  const backs = [5, 10, 15, 20, 30, 45, 60];
  const fwds = [10, 15, 20, 30, 45, 60, 90];
  openSheet('Skip intervals', `
    <h3 class="sheet-sub">Skip back</h3>
    <div class="chips">${backs.map((v) => `<button class="chip ${v === st.skipBack ? 'on' : ''}" data-b="${v}">${v}s</button>`).join('')}</div>
    <h3 class="sheet-sub">Skip forward</h3>
    <div class="chips">${fwds.map((v) => `<button class="chip ${v === st.skipForward ? 'on' : ''}" data-f="${v}">${v}s</button>`).join('')}</div>
    <p class="small muted">Also used by the lock screen and headphones. Tip: press and hold a skip button to open this.</p>`, (e) => {
    const b = e.target.dataset.b, f = e.target.dataset.f;
    if (!b && !f) return;
    player.savePrefs(b ? { skipBack: +b } : { skipForward: +f });
    e.target.parentElement.querySelectorAll('.chip').forEach((c) => c.classList.toggle('on', c === e.target));
  });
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
  // Tap to skip; press and hold to change the interval.
  for (const [sel, fn] of [['#p-back', player.back], ['#p-fwd', player.forward]]) {
    const btn = $(sel);
    let timer = null, held = false;
    btn.addEventListener('pointerdown', () => { held = false; timer = setTimeout(() => { held = true; skipSheet(); }, 550); });
    const cancel = () => clearTimeout(timer);
    btn.addEventListener('pointerup', cancel);
    btn.addEventListener('pointerleave', cancel);
    btn.addEventListener('contextmenu', (e) => e.preventDefault());
    btn.onclick = () => { if (!held) fn(); held = false; };
  }
  $('#p-skip').onclick = skipSheet;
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
  libs = [];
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
    else if (currentRoute === 'library' && libView === 'books' && libSort === 'played') { await loadProgMap(); redrawBooks?.(); }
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
