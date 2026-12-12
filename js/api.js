// Audiobookshelf API client.
//
// Every request carries the access token as a ?token= query parameter instead
// of an Authorization header. The server accepts both, and the query form keeps
// cross-origin requests simple: Audiobookshelf answers CORS preflights with
// "Access-Control-Allow-Headers: *", which browsers do not apply to
// Authorization.

import { kv } from './db.js';

export const APP_VERSION = '1.1.1';

let auth = null; // { server, accessToken, refreshToken, userId, username, libraryId }
let refreshing = null;

export class OfflineError extends Error {}
export class AuthError extends Error {}

export async function loadAuth() {
  auth = (await kv.get('auth')) || null;
  return auth;
}
export function getAuth() { return auth; }
async function saveAuth() { await kv.set('auth', auth); }

export async function setLibrary(libraryId) {
  auth.libraryId = libraryId;
  await saveAuth();
}

export async function deviceInfo() {
  let id = await kv.get('deviceId');
  if (!id) { id = crypto.randomUUID(); await kv.set('deviceId', id); }
  return {
    deviceId: id,
    clientName: 'Audiobook Client (web)',
    clientVersion: APP_VERSION,
    manufacturer: 'Apple',
    model: /iPad/.test(navigator.userAgent) ? 'iPad' : 'iPhone',
  };
}

// Accepts "https://host/audiobookshelf", or a pasted page URL such as
// "https://host/audiobookshelf/library/<id>" or ".../item/<id>".
export function parseServerInput(input) {
  let s = input.trim();
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  const url = new URL(s);
  let path = url.pathname.replace(/\/+$/, '');
  let libraryId = null;
  const m = path.match(/^(.*?)\/(library|item|config|login|account|stats)(\/([0-9a-f-]{36}))?(\/|$)/i);
  if (m) {
    if (m[2].toLowerCase() === 'library' && m[4]) libraryId = m[4];
    path = m[1];
  }
  return { server: url.origin + path, libraryId };
}

function decodeJwt(token) {
  try {
    const part = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(atob(part));
  } catch { return {}; }
}

export function tokenExpiresAt() {
  if (!auth?.accessToken) return 0;
  const { exp } = decodeJwt(auth.accessToken);
  return exp ? exp * 1000 : Infinity; // older servers issue tokens without expiry
}

export async function login(serverInput, username, password) {
  const { server, libraryId } = parseServerInput(serverInput);
  let res;
  try {
    res = await fetch(server + '/login', {
      method: 'POST',
      credentials: 'omit',
      headers: { 'Content-Type': 'application/json', 'x-return-tokens': 'true' },
      body: JSON.stringify({ username, password }),
    });
  } catch (e) {
    throw new Error(
      "Couldn't reach the server. Check the address, that Tailscale is connected, " +
      'and that the server admin added https://tacobears.github.io under Settings → CORS allowed origins.'
    );
  }
  if (res.status === 401) throw new Error('Wrong username or password.');
  if (res.status === 429) throw new Error('Too many login attempts. Wait a few minutes and try again.');
  if (!res.ok) throw new Error(`Login failed (HTTP ${res.status}). Is that the right server address?`);
  const data = await res.json();
  const u = data.user;
  auth = {
    server,
    accessToken: u.accessToken || u.token,
    refreshToken: u.refreshToken || null,
    userId: u.id,
    username: u.username,
    libraryId: libraryId || data.userDefaultLibraryId || null,
  };
  await saveAuth();
  return data;
}

export async function logout() {
  if (auth?.refreshToken) {
    fetch(auth.server + '/logout', {
      method: 'POST', credentials: 'omit',
      headers: { 'x-refresh-token': auth.refreshToken },
    }).catch(() => {});
  }
  auth = null;
  await kv.del('auth');
}

// Exchanges the refresh token for a new access token. Only one runs at a time,
// because the server rotates the refresh token on every use.
export function refreshToken() {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    if (!auth?.refreshToken) throw new AuthError('Please log in again.');
    let res;
    try {
      res = await fetch(auth.server + '/auth/refresh', {
        method: 'POST', credentials: 'omit',
        headers: { 'x-refresh-token': auth.refreshToken },
      });
    } catch { throw new OfflineError('offline'); }
    if (res.status === 401) throw new AuthError('Your login expired. Please log in again.');
    if (!res.ok) throw new Error(`Refresh failed (HTTP ${res.status})`);
    const data = await res.json();
    auth.accessToken = data.user.accessToken;
    if (data.user.refreshToken) auth.refreshToken = data.user.refreshToken;
    await saveAuth();
    return auth.accessToken;
  })().finally(() => { refreshing = null; });
  return refreshing;
}

// Makes sure the access token is good for at least `minMs` more.
export async function ensureFreshToken(minMs = 5 * 60 * 1000) {
  if (!auth) throw new AuthError('Not logged in');
  // Never ask for more than a quarter of the token's lifetime, in case the
  // server is configured with very short-lived tokens.
  const { exp, iat } = decodeJwt(auth.accessToken);
  if (exp && iat) minMs = Math.min(minMs, ((exp - iat) * 1000) / 4);
  if (tokenExpiresAt() - Date.now() < minMs) await refreshToken();
  return auth.accessToken;
}

function withToken(url) {
  return url + (url.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(auth.accessToken);
}

export function mediaUrl(path) {
  return withToken(auth.server + path);
}
export function coverUrl(itemId, width = 400) {
  return withToken(`${auth.server}/api/items/${itemId}/cover?width=${width}&format=jpeg`);
}

export async function api(path, { method = 'GET', body, keepalive = false, raw = false, headers = {} } = {}) {
  if (!auth) throw new AuthError('Not logged in');
  if (!navigator.onLine) throw new OfflineError('offline');
  try { await ensureFreshToken(60 * 1000); } catch (e) { if (e instanceof AuthError) throw e; }
  const doFetch = () => fetch(withToken(auth.server + path), {
    method,
    credentials: 'omit',
    keepalive,
    headers: body !== undefined ? { 'Content-Type': 'application/json', ...headers } : headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let res;
  try { res = await doFetch(); } catch { throw new OfflineError('offline'); }
  if (res.status === 401) {
    await refreshToken();
    try { res = await doFetch(); } catch { throw new OfflineError('offline'); }
  }
  if (raw) return res;
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`${method} ${path} failed (HTTP ${res.status}) ${text}`.trim());
  }
  const type = res.headers.get('content-type') || '';
  return type.includes('json') ? res.json() : res.text();
}
