// Goodreads has had no public API since 2020, so this works with links and
// with the CSV file Goodreads lets you export (My Books → Import and export).

import { kv } from './db.js';
import { api } from './api.js';
import * as shelves from './shelves.js';
import * as sync from './sync.js';

export function link({ isbn, asin, title, author } = {}) {
  const clean = (s) => String(s || '').replace(/[^0-9Xx]/g, '');
  const q = clean(isbn).length >= 10 ? clean(isbn) : `${title || ''} ${author || ''}`.trim();
  return `https://www.goodreads.com/search?q=${encodeURIComponent(q)}`;
}

// ---------- CSV ----------
export function parseCsv(text) {
  const rows = [];
  let row = [], field = '', inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else inQ = false; }
      else field += c;
    } else if (c === '"') inQ = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.length > 1 || row[0]) rows.push(row);
      row = [];
    } else field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  const [head, ...rest] = rows;
  if (!head) return [];
  return rest.map((r) => Object.fromEntries(head.map((h, i) => [h.trim(), (r[i] || '').trim()])));
}

const csvCell = (v) => {
  const s = String(v ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const unIsbn = (s) => String(s || '').replace(/^="?|"$/g, '').replace(/[^0-9Xx]/g, '');

// ---------- matching against your libraries ----------
async function ownedIndex() {
  const libs = (await shelves.libraries()).filter((l) => l.mediaType !== 'podcast');
  const byTitle = new Map();
  for (const l of libs) {
    let c = await kv.get('library:' + l.id);
    if (!c?.items?.length && navigator.onLine) {
      // Not browsed yet on this phone: fetch a light list.
      try {
        const r = await api(`/api/libraries/${l.id}/items?limit=0&minified=1`);
        c = { items: (r.results || []).map((x) => ({ id: x.id, title: x.media?.metadata?.title || '', author: x.media?.metadata?.authorName || '' })) };
      } catch {}
    }
    for (const i of c?.items || []) {
      const k = shelves.normTitle(i.title);
      if (!byTitle.has(k)) byTitle.set(k, []);
      byTitle.get(k).push(i);
    }
  }
  return byTitle;
}

const lastName = (a) => String(a || '').toLowerCase().split(/[ ,]+/).filter(Boolean).pop() || '';

function match(index, title, author) {
  // Goodreads titles often carry the series in brackets: "Title (Series, #2)".
  const tries = [title, title.replace(/\s*\(.*\)\s*$/, ''), title.split(':')[0]];
  for (const t of tries) {
    const hits = index.get(shelves.normTitle(t));
    if (!hits) continue;
    const ln = lastName(author);
    return hits.find((h) => !ln || h.author.toLowerCase().includes(ln)) || null;
  }
  return null;
}

// Works out what an import would do, without changing anything.
export async function planImport(csvText) {
  const rows = parseCsv(csvText);
  if (!rows.length || !('Exclusive Shelf' in rows[0]) || !('Title' in rows[0])) {
    throw new Error("That doesn't look like a Goodreads export. On Goodreads use My Books → Import and export → Export Library.");
  }
  const index = await ownedIndex();
  const progress = new Map((await sync.allProgress()).map((p) => [p.libraryItemId, p]));
  const wishes = await shelves.wishlist();
  const wished = new Set(wishes.map((w) => shelves.normTitle(w.title)));
  const plan = { toWish: [], toFinish: [], alreadyFinished: 0, readNotOwned: 0, total: rows.length };
  for (const r of rows) {
    const title = r['Title'], author = r['Author'];
    const shelf = r['Exclusive Shelf'];
    const owned = match(index, title, author);
    if (shelf === 'to-read') {
      if (wished.has(shelves.normTitle(title)) || (owned && wished.has(shelves.normTitle(owned.title)))) continue;
      plan.toWish.push({ title, author, isbn: unIsbn(r['ISBN13']) || unIsbn(r['ISBN']), itemId: owned?.id || null });
    } else if (shelf === 'read') {
      if (!owned) { plan.readNotOwned++; continue; }
      const p = progress.get(owned.id);
      if (p?.isFinished) { plan.alreadyFinished++; continue; }
      plan.toFinish.push({ title: owned.title, author: owned.author, itemId: owned.id, started: (p?.currentTime || 0) > 5, dateRead: r['Date Read'] });
    }
  }
  return plan;
}

export async function applyImport(plan, { wish = true, finish = true } = {}) {
  let wishAdded = 0, finished = 0, failed = 0;
  if (wish) {
    if (plan.toWish.length) {
      await shelves.addWishes(plan.toWish.map((w) => ({ title: w.title, author: w.author, isbn: w.isbn, itemId: w.itemId, note: 'From Goodreads to-read' })));
      wishAdded = plan.toWish.length;
    }
  }
  if (finish) {
    for (const f of plan.toFinish.filter((x) => !x.started)) {
      try {
        await api(`/api/me/progress/${f.itemId}`, { method: 'PATCH', body: { isFinished: true } });
        finished++;
      } catch { failed++; }
    }
    try { await sync.pullServerProgress(); } catch {}
  }
  return { wishAdded, finished, failed };
}

// A CSV that Goodreads' own importer accepts (Import and export → Import).
export async function buildExport() {
  const index = await ownedIndex();
  const byId = new Map();
  for (const list of index.values()) for (const i of list) byId.set(i.id, i);
  const lines = [['Title', 'Author', 'ISBN', 'My Rating', 'Exclusive Shelf', 'Date Read', 'Bookshelves'].join(',')];
  let read = 0, toRead = 0;
  for (const p of await sync.allProgress()) {
    if (!p.isFinished) continue;
    const it = byId.get(p.libraryItemId);
    if (!it) continue;
    const d = p.updatedAt ? new Date(p.updatedAt) : null;
    const date = d ? `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}` : '';
    lines.push([it.title, it.author, '', '', 'read', date, 'audiobook'].map(csvCell).join(','));
    read++;
  }
  for (const w of await shelves.wishlist()) {
    lines.push([w.title, w.author, '', '', 'to-read', '', 'audiobook'].map(csvCell).join(','));
    toRead++;
  }
  return { csv: lines.join('\n') + '\n', read, toRead };
}
