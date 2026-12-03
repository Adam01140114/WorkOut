// Fitness Tracker (was Smart Calorie Tracker): the Mac's own server for the Tailscale link (https://platnms-mac-mini.tail7f705f.ts.net/workout/,
// Funnel path /workout -> 127.0.0.1:7791; Funnel strips the /workout prefix).
//
// It does two jobs:
//   1. Serves the app's top-level files (index.html, food.html, images, local-backend.js). Never .git, dotfiles,
//      tests, this folder or script.js. In index.html it swaps the three Firebase SDK <script> tags for
//      local-backend.js, so the page talks to this server instead of Firebase.
//   2. Stands in for Firebase under /api/: accounts (email + password, scrypt hashes, an HttpOnly session cookie)
//      and the app's documents (users/{uid}, users/{uid}/progress/data, users/{uid}/images/{id}) in SQLite.
//      Each account can read and write only its own users/{uid}/... documents (the same rule as firestore.rules).
//
//   3. Meal photos under /api/meals (meals.js): Log food takes up to 6 photos of a meal, the Mac keeps them on the
//      VCR Drive, and Claude reads them together for the dish, its ingredients and the calories (meal-ai.js through
//      Claude Code or an API key, else the scheduled task via meal-queue.js).
//   4. Cardio photos under /api/cardio-photos (cardio-photos.js): photos added to a cardio log entry, kept on the
//      VCR Drive; the entry in the progress document lists their ids.
//
// The GitHub Pages copy of the app is untouched and keeps using Firebase.
// Run: node server/server.js   (PORT, HOST, DATA_DIR, APP_DIR, MAX_ACCOUNTS, ANTHROPIC_KEY_FILE, MEAL_OWNER_EMAILS
// env vars). Tests: test/local-server-test.js, test/meals-test.js, test/cardio-photos-test.js
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { createMeals } = require('./meals');
const { createCardioPhotos } = require('./cardio-photos');

const APP_DIR = path.resolve(process.env.APP_DIR || path.join(__dirname, '..'));
const DATA_DIR = path.resolve(process.env.DATA_DIR || '/Volumes/VCR Drive/WorkOut/data');
const PORT = +(process.env.PORT || 7791);
const HOST = process.env.HOST || '127.0.0.1';
const RATE_SCALE = Math.max(1, +(process.env.RATE_LIMIT_SCALE || 1));
const LIMITS = {
  maxAccounts: Math.max(1, +(process.env.MAX_ACCOUNTS || 25)), // the link is public: cap who can fill the Mac's disk
  bodyBytes: 2_000_000,      // one request (a document write)
  docBytes: 1_048_576,       // one document, like Firestore's 1 MiB
  importBytes: 15_000_000,   // a whole account copied from Firebase in one request
  userBytes: 60_000_000,     // everything one account stores
  sessionDays: 180,          // stay signed in (Firebase keeps you signed in until you sign out)
  backupsKept: 14,
};
const SESSION_COOKIE = 'wo_session';

// ---------------------------------------------------------------- storage
// Data on an external drive (/Volumes/...): if the drive isn't mounted, don't start (creating the folder would put
// the data on the Mac's own disk instead). launchd starts the server again; wait a minute so the log stays short.
const volume = DATA_DIR.match(/^\/Volumes\/[^/]+/);
if (volume) {
  let mounted = false;
  try { mounted = fs.statSync(volume[0]).dev !== fs.statSync('/Volumes').dev; } catch { /* not there */ }
  if (!mounted) {
    console.error(new Date().toISOString(), `${volume[0]} isn't connected, so the server can't reach its data in ${DATA_DIR}. Trying again in a minute.`);
    setTimeout(() => process.exit(78), 60_000);
    return;
  }
}
fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
const db = new DatabaseSync(path.join(DATA_DIR, 'workout.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS users (
    uid TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    pw TEXT NOT NULL,
    created_at TEXT NOT NULL,
    copied_from_firebase_at TEXT
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS docs (
    uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
    path TEXT NOT NULL,          -- relative to users/{uid}: '' (profile), 'progress/data', 'images/{id}'
    data TEXT NOT NULL,          -- JSON object
    updated_at TEXT NOT NULL,
    PRIMARY KEY (uid, path)
  );
`);
const q = (sql) => db.prepare(sql);
const SQL = {
  userByEmail: q('SELECT * FROM users WHERE email = ?'),
  userByUid: q('SELECT uid, email FROM users WHERE uid = ?'),
  countUsers: q('SELECT COUNT(*) AS n FROM users'),
  addUser: q('INSERT INTO users (uid, email, pw, created_at, copied_from_firebase_at) VALUES (?, ?, ?, ?, ?)'),
  delUser: q('DELETE FROM users WHERE uid = ?'),
  addSession: q('INSERT INTO sessions (token_hash, uid, created_at, expires_at) VALUES (?, ?, ?, ?)'),
  session: q('SELECT s.uid, s.created_at, s.expires_at, u.email FROM sessions s JOIN users u ON u.uid = s.uid WHERE s.token_hash = ?'),
  extendSession: q('UPDATE sessions SET expires_at = ? WHERE token_hash = ?'),
  delSession: q('DELETE FROM sessions WHERE token_hash = ?'),
  purgeSessions: q('DELETE FROM sessions WHERE expires_at < ?'),
  getDoc: q('SELECT data FROM docs WHERE uid = ? AND path = ?'),
  docSize: q('SELECT length(CAST(data AS BLOB)) AS n FROM docs WHERE uid = ? AND path = ?'),
  userSize: q('SELECT COALESCE(SUM(length(CAST(data AS BLOB))), 0) AS n FROM docs WHERE uid = ?'),
  putDoc: q(`INSERT INTO docs (uid, path, data, updated_at) VALUES (?, ?, ?, ?)
             ON CONFLICT (uid, path) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`),
  delDoc: q('DELETE FROM docs WHERE uid = ? AND path = ?'),
  listDocs: q("SELECT path, data FROM docs WHERE uid = ? AND path LIKE ? ESCAPE '\\' ORDER BY path"),
};
function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
}

// A dated copy of the database every day (VACUUM INTO makes a consistent copy while the server runs).
function backup() {
  try {
    const dir = path.join(DATA_DIR, 'backups');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { mode: 0o700 }); // never recursive: see the drive check above
    const file = path.join(dir, `workout-${new Date().toLocaleDateString('en-CA')}.db`); // local date, YYYY-MM-DD
    if (!fs.existsSync(file)) db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
    const old = fs.readdirSync(dir).filter(f => /^workout-\d{4}-\d{2}-\d{2}\.db$/.test(f)).sort().slice(0, -LIMITS.backupsKept);
    for (const f of old) fs.unlinkSync(path.join(dir, f));
  } catch (e) { log('backup failed:', e.message); }
}

// ---------------------------------------------------------------- helpers
function log(...a) { console.log(new Date().toISOString(), ...a); }
class ApiError extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } }
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };
function scrypt(password, salt, o) {
  return new Promise((ok, fail) => crypto.scrypt(password, salt, o.keylen, { N: o.N, r: o.r, p: o.p, maxmem: 64 * 1024 * 1024 },
    (err, key) => err ? fail(err) : ok(key)));
}
async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, SCRYPT);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), key.toString('base64')].join('$');
}
async function checkPassword(password, stored) {
  const [kind, N, r, p, salt, key] = String(stored).split('$');
  if (kind !== 'scrypt') return false;
  const want = Buffer.from(key, 'base64');
  const got = await scrypt(password, Buffer.from(salt, 'base64'), { N: +N, r: +r, p: +p, keylen: want.length });
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

function cleanEmail(v) {
  const email = String(v || '').trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ApiError(400, 'auth/invalid-email', 'That email address doesn\'t look right.');
  return email;
}
function cleanPassword(v) {
  const password = typeof v === 'string' ? v : '';
  if (password.length < 6) throw new ApiError(400, 'auth/weak-password', 'Password must be at least 6 characters.');
  if (password.length > 200) throw new ApiError(400, 'auth/weak-password', 'Password must be at most 200 characters.');
  return password;
}

// Per-key fixed windows. Behind Funnel every request comes from 127.0.0.1, so the client is the LAST
// X-Forwarded-For entry (the one Tailscale adds; earlier entries are whatever the client sent).
const buckets = new Map();
function allow(key, max, windowMs) {
  const now = Date.now();
  let b = buckets.get(key);
  if (!b || b.reset <= now) { b = { n: 0, reset: now + windowMs }; buckets.set(key, b); }
  b.n += 1;
  return b.n <= max * RATE_SCALE;
}
// Checks a key without counting this request (for limits that only count failures).
function overLimit(key, max) {
  const b = buckets.get(key);
  return !!b && b.reset > Date.now() && b.n >= max * RATE_SCALE;
}
function limit(key, max, windowMs, message) {
  if (!allow(key, max, windowMs)) throw new ApiError(429, 'auth/too-many-requests', message || 'Too many tries. Wait a few minutes and try again.');
}
setInterval(() => { const now = Date.now(); for (const [k, b] of buckets) if (b.reset <= now) buckets.delete(k); }, 60_000).unref();
function clientIp(req) {
  const xff = String(req.headers['x-forwarded-for'] || '').split(',').map(s => s.trim()).filter(Boolean);
  return xff.length ? xff[xff.length - 1] : (req.socket.remoteAddress || '?');
}

function readBody(req, max) {
  return new Promise((ok, fail) => {
    const len = +(req.headers['content-length'] || 0);
    if (len > max) { fail(new ApiError(413, 'resource-exhausted', 'That is too much data for one save.')); req.resume(); return; }
    const parts = []; let size = 0, done = false;
    req.on('data', (c) => {
      if (done) return;
      size += c.length;
      if (size > max) { done = true; fail(new ApiError(413, 'resource-exhausted', 'That is too much data for one save.')); req.resume(); return; }
      parts.push(c);
    });
    req.on('end', () => { if (done) return; done = true; ok(Buffer.concat(parts).toString('utf8')); });
    req.on('error', (e) => { if (!done) { done = true; fail(e); } });
  });
}
async function readJson(req, max) {
  if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) throw new ApiError(415, 'invalid-argument', 'Send JSON.');
  const text = await readBody(req, max);
  try { return text ? JSON.parse(text) : {}; } catch { throw new ApiError(400, 'invalid-argument', 'That data could not be read.'); }
}
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function send(res, status, body, headers = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff', ...headers });
  res.end(text);
}

// ---------------------------------------------------------------- sessions
function readCookie(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
}
// The cookie only goes to this app's API: Path=/workout/api/ on the Tailscale link, /api/ on localhost.
function cookiePath(req) {
  const base = String(req.headers['x-base-path'] || '/');
  return (/^\/(?:[A-Za-z0-9_-]+\/){0,4}$/.test(base) ? base : '/') + 'api/';
}
function isLocalHost(req) { return /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(String(req.headers.host || '')); }
// HTTPS-only unless this is a plain-http request on this Mac itself (Funnel adds X-Forwarded-Proto: https).
function isHttps(req) { return req.headers['x-forwarded-proto'] === 'https' || !isLocalHost(req); }
function sessionCookie(req, token, maxAgeSec) {
  return `${SESSION_COOKIE}=${token}; Path=${cookiePath(req)}; Max-Age=${maxAgeSec}; HttpOnly; SameSite=Strict${isHttps(req) ? '; Secure' : ''}`;
}
function startSession(req, uid) {
  const token = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  SQL.addSession.run(sha256(token), uid, now, now + LIMITS.sessionDays * 864e5);
  return sessionCookie(req, token, LIMITS.sessionDays * 86400);
}
function currentSession(req) {
  const token = readCookie(req, SESSION_COOKIE);
  if (!token || token.length > 100) return null;
  const s = SQL.session.get(sha256(token));
  if (!s || s.expires_at < Date.now()) return null;
  return { ...s, token };
}
function requireUser(req) {
  const s = currentSession(req);
  if (!s) throw new ApiError(401, 'unauthenticated', 'Please sign in again.');
  return s;
}

// ---------------------------------------------------------------- documents
// Firestore-style paths. users/{uid} and below only, and only your own uid.
const SEGMENT = /^[A-Za-z0-9_-]{1,128}$/;
function parsePath(raw, s, kind) {
  let segs;
  try { segs = String(raw).split('/').map(decodeURIComponent); } catch { throw new ApiError(400, 'invalid-argument', 'Bad path.'); }
  if (segs.length < 2 || segs.length > 6 || !segs.every(x => SEGMENT.test(x)) || segs[0] !== 'users') throw new ApiError(400, 'invalid-argument', 'Bad path.');
  if (kind === 'doc' && segs.length % 2 !== 0) throw new ApiError(400, 'invalid-argument', 'That is not a document path.');
  if (kind === 'collection' && segs.length % 2 !== 1) throw new ApiError(400, 'invalid-argument', 'That is not a collection path.');
  if (segs[1] !== s.uid) throw new ApiError(403, 'permission-denied', 'Missing or insufficient permissions.');
  return segs.slice(2).join('/');
}
function isRelDocPath(rel) {
  if (rel === '') return true;
  const segs = rel.split('/');
  return segs.length % 2 === 0 && segs.length <= 4 && segs.every(x => SEGMENT.test(x));
}
function encodeDoc(data) {
  if (!isPlainObject(data)) throw new ApiError(400, 'invalid-argument', 'A document must be an object.');
  const text = JSON.stringify(data);
  if (Buffer.byteLength(text) > LIMITS.docBytes) throw new ApiError(413, 'resource-exhausted', 'That document is too big (over 1 MB).');
  return text;
}
function checkQuota(uid, rel, text) {
  const old = SQL.docSize.get(uid, rel);
  const total = SQL.userSize.get(uid).n - (old ? old.n : 0) + Buffer.byteLength(text);
  if (total > LIMITS.userBytes) throw new ApiError(413, 'resource-exhausted', 'This account is out of space on the Mac.');
}

// ---------------------------------------------------------------- meal photos
// New photos are read right away by Claude Code (signed in on the Mac) or a Claude API key; with neither, they wait
// for the scheduled Claude task (meal-queue.js). See meal-ai.js.
let analyzeMeal = null;
try { ({ analyzeMeal } = require('./meal-ai')); } catch (e) { log('meal reader off: could not load meal-ai.js:', e.message); }
const meals = createMeals({ db, dataDir: DATA_DIR, log, ApiError, readJson, send, analyze: analyzeMeal });
const cardioPhotos = createCardioPhotos({ db, dataDir: DATA_DIR, log, ApiError, readJson, send });

// ---------------------------------------------------------------- data waiting for a new account
// server/firebase-to-mac.js copies an account's Firebase data to DATA_DIR/pending-imports/ ahead of time. The first
// sign-up on the Mac with that email starts with it (no Firebase password needed). Ignored after 14 days.
function pendingImportFile(email) { return path.join(DATA_DIR, 'pending-imports', sha256(email).slice(0, 32) + '.json'); }
function readPendingImport(email) {
  const file = pendingImportFile(email);
  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  if (!data || data.email !== email || !isPlainObject(data.docs) || !(Date.now() - Date.parse(data.createdAt) < 14 * 864e5)) return null;
  const docs = [];
  let total = 0;
  for (const [rel, d] of Object.entries(data.docs)) {
    if (!isRelDocPath(rel)) continue;
    let text;
    try { text = encodeDoc(d); } catch (e) { log('pending import: skipped', rel, '-', e.message); continue; }
    total += Buffer.byteLength(text);
    docs.push([rel, text]);
  }
  if (total > LIMITS.userBytes) { log('pending import is over the per-account limit, not used'); return null; }
  return { file, docs };
}
function removePendingImport(email) { try { fs.unlinkSync(pendingImportFile(email)); } catch { /* none */ } }

// ---------------------------------------------------------------- API
async function api(req, res, route) {
  const ip = clientIp(req);
  limit('ip:' + ip, 1200, 60_000, 'Too many requests. Wait a minute and try again.');
  // Writes must come from the app's own page: a custom header (cross-site pages can't send it without CORS,
  // which this server never allows) plus the SameSite=Strict cookie.
  if (req.method !== 'GET' && req.headers['x-workout-client'] !== '1') throw new ApiError(403, 'permission-denied', 'Not allowed.');

  if (route === 'auth/me' && req.method === 'GET') {
    const s = currentSession(req);
    if (!s) return send(res, 200, { user: null });
    const headers = {};
    if (Date.now() - s.created_at > 30 * 864e5 && s.expires_at - Date.now() < (LIMITS.sessionDays - 30) * 864e5) {
      SQL.extendSession.run(Date.now() + LIMITS.sessionDays * 864e5, sha256(s.token));
      headers['Set-Cookie'] = sessionCookie(req, s.token, LIMITS.sessionDays * 86400);
    }
    return send(res, 200, { user: { uid: s.uid, email: s.email } }, headers);
  }

  if (route === 'auth/login' && req.method === 'POST') {
    const body = await readJson(req, 10_000);
    limit('login-ip:' + ip, 30, 15 * 60_000);
    const email = cleanEmail(body.email), password = typeof body.password === 'string' ? body.password : '';
    const u = SQL.userByEmail.get(email);
    if (!u) { log('sign-in: no such account, from', ip); throw new ApiError(404, 'auth/user-not-found', 'No account with that email on this Mac.'); }
    // 20 wrong passwords in an hour lock the account for the rest of that hour, from anywhere, even with the
    // right password: otherwise a guesser spread over many addresses could keep trying.
    const failKey = 'login-fail:' + email;
    if (overLimit(failKey, 20)) throw new ApiError(429, 'auth/too-many-requests', 'Too many wrong passwords for this account. Wait an hour and try again.');
    if (!(await checkPassword(password, u.pw))) {
      allow(failKey, 20, 60 * 60_000);
      log('sign-in: wrong password for', u.uid, 'from', ip);
      throw new ApiError(400, 'auth/wrong-password', 'Wrong password. Please try again.');
    }
    log('sign-in', u.uid, 'from', ip);
    return send(res, 200, { user: { uid: u.uid, email: u.email } }, { 'Set-Cookie': startSession(req, u.uid) });
  }

  if ((route === 'auth/signup' || route === 'auth/import') && req.method === 'POST') {
    const importing = route === 'auth/import';
    const body = await readJson(req, importing ? LIMITS.importBytes : 10_000);
    limit('signup-ip:' + ip, 10, 60 * 60_000, 'Too many new accounts from here. Try again in an hour.');
    const email = cleanEmail(body.email), password = cleanPassword(body.password);
    const docs = [];
    if (importing) {
      if (!isPlainObject(body.docs)) throw new ApiError(400, 'invalid-argument', 'Nothing to copy.');
      let total = 0;
      for (const [rel, data] of Object.entries(body.docs)) {
        if (!isRelDocPath(rel)) throw new ApiError(400, 'invalid-argument', 'Bad path in the copied data.');
        const text = encodeDoc(data);
        total += Buffer.byteLength(text);
        docs.push([rel, text]);
      }
      if (total > LIMITS.userBytes) throw new ApiError(413, 'resource-exhausted', 'That account has more data than the Mac allows per account.');
    }
    const pending = importing ? null : readPendingImport(email);
    if (pending) docs.push(...pending.docs);
    const pw = await hashPassword(password);
    const uid = crypto.randomBytes(14).toString('hex');
    const now = new Date().toISOString();
    tx(() => {
      if (SQL.userByEmail.get(email)) throw new ApiError(409, 'auth/email-already-in-use', 'There is already an account with that email on this Mac. Sign in instead.');
      if (SQL.countUsers.get().n >= LIMITS.maxAccounts) throw new ApiError(403, 'auth/operation-not-allowed', 'This Mac isn\'t taking new accounts.');
      SQL.addUser.run(uid, email, pw, now, importing || pending ? now : null);
      for (const [rel, text] of docs) SQL.putDoc.run(uid, rel, text, now);
    });
    removePendingImport(email);
    log(importing ? `account copied from Firebase (${docs.length} documents)` : pending ? `account created with its Firebase data copied ahead of time (${docs.length} documents)` : 'account created', uid, 'from', ip);
    return send(res, 200, { user: { uid, email } }, { 'Set-Cookie': startSession(req, uid) });
  }

  if (route === 'auth/logout' && req.method === 'POST') {
    const s = currentSession(req);
    if (s) SQL.delSession.run(sha256(s.token));
    return send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, '', 0) });
  }

  if (route === 'auth/account' && req.method === 'DELETE') {
    const s = requireUser(req);
    SQL.delUser.run(s.uid); // sessions, documents and meals go with it (ON DELETE CASCADE)
    meals.removeUser(s.uid);
    cardioPhotos.removeUser(s.uid);
    log('account deleted', s.uid);
    return send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, '', 0) });
  }

  if (route.startsWith('doc/')) {
    const s = requireUser(req);
    limit('user:' + s.uid, 600, 60_000, 'Too many saves. Wait a minute and try again.');
    const rel = parsePath(route.slice(4), s, 'doc');
    if (req.method === 'GET') {
      const row = SQL.getDoc.get(s.uid, rel);
      return send(res, 200, row ? { exists: true, data: JSON.parse(row.data) } : { exists: false });
    }
    if (req.method === 'PUT' || req.method === 'PATCH') {
      const body = await readJson(req, LIMITS.bodyBytes);
      if (!isPlainObject(body.data)) throw new ApiError(400, 'invalid-argument', 'A document must be an object.');
      tx(() => {
        const row = SQL.getDoc.get(s.uid, rel);
        if (req.method === 'PATCH' && !row) throw new ApiError(404, 'not-found', 'No document to update.');
        const merge = req.method === 'PATCH' || body.merge === true;
        const data = merge && row ? { ...JSON.parse(row.data), ...body.data } : body.data;
        const text = encodeDoc(data);
        checkQuota(s.uid, rel, text);
        SQL.putDoc.run(s.uid, rel, text, new Date().toISOString());
      });
      return send(res, 200, { ok: true });
    }
    if (req.method === 'DELETE') {
      SQL.delDoc.run(s.uid, rel);
      return send(res, 200, { ok: true });
    }
  }

  if (route === 'meals' || route.startsWith('meals/')) {
    const s = requireUser(req);
    limit('user:' + s.uid, 600, 60_000, 'Too many requests. Wait a minute and try again.');
    return meals.handle(req, res, route, s);
  }

  if (route === 'cardio-photos' || route.startsWith('cardio-photos/')) {
    const s = requireUser(req);
    limit('user:' + s.uid, 600, 60_000, 'Too many requests. Wait a minute and try again.');
    return cardioPhotos.handle(req, res, route, s);
  }

  if (route.startsWith('list/') && req.method === 'GET') {
    const s = requireUser(req);
    limit('user:' + s.uid, 600, 60_000, 'Too many requests. Wait a minute and try again.');
    const rel = parsePath(route.slice(5), s, 'collection');
    const prefix = rel.replace(/[\\%_]/g, (c) => '\\' + c) + '/%';
    const docs = SQL.listDocs.all(s.uid, prefix)
      .filter(r => !r.path.slice(rel.length + 1).includes('/'))
      .map(r => ({ id: r.path.slice(rel.length + 1), data: JSON.parse(r.data) }));
    return send(res, 200, { docs });
  }

  throw new ApiError(404, 'not-found', 'Not found.');
}

// ---------------------------------------------------------------- static files
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml', '.gif': 'image/gif',
  '.webp': 'image/webp', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json',
};
const SKIP = new Set(['script.js']); // old copy of the app's code, not used by any page
const FIREBASE_SDK = /[ \t]*<script src="https:\/\/www\.gstatic\.com\/firebasejs\/[^"]+"><\/script>\r?\n?/g;
// Funnel sends both /workout and /workout/ as "/": a page opened without the slash would resolve its relative
// links against the site root, so add the slash first.
const LOCAL_SCRIPTS = '  <script>if(!/\\/$|\\.html$/.test(location.pathname))location.replace(location.pathname+"/"+location.search+location.hash);</script>\n' +
  '  <script src="local-backend.js"></script>\n';
function useLocalBackend(html) {
  let first = true;
  const out = html.replace(FIREBASE_SDK, () => { if (!first) return ''; first = false; return LOCAL_SCRIPTS; });
  if (first || /gstatic\.com\/firebasejs/.test(out)) throw new Error('index.html: could not swap the Firebase SDK for local-backend.js');
  return out;
}

function serveStatic(req, res, name) {
  if (name === '' || name === 'workout' || name === 'workout/') name = 'index.html';
  const type = TYPES[path.extname(name).toLowerCase()];
  const ok = /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) && type && !SKIP.has(name);
  if (!ok || (req.method !== 'GET' && req.method !== 'HEAD')) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
  fs.readFile(path.join(APP_DIR, name), (err, body) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    if (name === 'index.html') {
      try { body = Buffer.from(useLocalBackend(body.toString('utf8'))); }
      catch (e) { log(e.message); res.writeHead(500, { 'Content-Type': 'text/plain' }); return res.end('The app could not be prepared. See the server log.'); }
    }
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin' });
    res.end(req.method === 'HEAD' ? undefined : body);
  });
}

// ---------------------------------------------------------------- server
function handler(req, res) {
  let pathname;
  try { pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname); }
  catch { res.writeHead(400); return res.end('Bad request'); }
  let name = pathname.replace(/^\/+/, '');
  if (name.startsWith('workout/api/')) name = name.slice('workout/'.length); // in case the prefix ever arrives
  if (name.startsWith('api/')) {
    const route = new URL(req.url, 'http://x').pathname.replace(/^\/+(workout\/)?api\//, ''); // keep %-encoding for paths
    return api(req, res, route).catch((e) => {
      if (e instanceof ApiError) return send(res, e.status, { error: { code: e.code, message: e.message } });
      log('error', req.method, route.split('/')[0], e && e.stack || e);
      send(res, 500, { error: { code: 'internal', message: 'Something went wrong on the Mac. Please try again.' } });
    });
  }
  serveStatic(req, res, name);
}

function start(port = PORT, host = HOST) {
  SQL.purgeSessions.run(Date.now());
  backup();
  meals.resume();
  cardioPhotos.sweep();
  setInterval(() => { SQL.purgeSessions.run(Date.now()); backup(); cardioPhotos.sweep(); }, 6 * 3600_000).unref();
  const server = http.createServer(handler);
  server.headersTimeout = 20_000;
  server.requestTimeout = 60_000;
  return new Promise((ok) => server.listen(port, host, () => {
    log(`serving ${APP_DIR} on ${host}:${server.address().port}, data in ${DATA_DIR}`);
    ok(server);
  }));
}

module.exports = { start, useLocalBackend, DATA_DIR, sweepCardioPhotos: (now) => cardioPhotos.sweep(now) };
if (require.main === module) start();
