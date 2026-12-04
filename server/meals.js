// Meal photos for the Tailscale copy of the app: the person takes or uploads one or more photos of a meal (other
// angles, the package label, the menu), the Mac keeps them, and Claude works out the dish, its ingredients and the
// calories from all of them together. Used by server.js (the /api/meals routes) and meal-queue.js (the scheduled
// Claude task that reads waiting meals).
//
// Storage (all under DATA_DIR, which lives on the VCR Drive):
//   meals table in workout.db: one row per meal (date, time, note, status, how many photos, Claude's answer)
//   meals/{uid}/{id}.jpg          the first photo, at most 1568px on its long side (resized on the phone)
//   meals/{uid}/{id}-thumb.jpg    its 480px square for the day view
//   meals/{uid}/{id}-{n}.jpg      photo n (2..6) of the same meal, and {id}-{n}-thumb.jpg
// Meals logged before Dec 1, 2026 have one photo (photos = 1) and their items may use "portion" for the amount.
//
// Ingredients (the items column): [{name, amount, calories}]. Whenever a meal has ingredients, its calories are
// their sum: cleanResult() and the PATCH route recompute it, so the total and the list can't disagree.
//
// Status: 'waiting' (no calories yet) -> 'done' (Claude answered, or the person typed calories) or 'failed'.
// Who reads a waiting meal: Claude Code signed in on the Mac, else a working Claude API key (meal-ai.js), right
// away. Otherwise it waits for the "Meal photo calories" scheduled task in the Claude app, which runs
// `node server/meal-queue.js` every 15 minutes.
//
// Photos are only taken from the Mac's owner accounts (MEAL_OWNER_EMAILS, comma-separated; if unset, the oldest
// account on the Mac), because a Claude session with access to this Mac looks at them.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const LIMITS = {
  maxPhotos: 6,              // photos in one meal
  bodyBytes: 34_000_000,     // one upload: every photo + thumbnail as base64 JSON
  mealBytes: 24_000_000,     // all photos of one meal together (a 1568px phone JPEG is about 0.3-1 MB)
  photoBytes: 8_000_000,
  thumbBytes: 600_000,
  noteChars: 600,            // room for the brand, the kind and how much (Dec 3, 2026; was 300)
  titleChars: 80,
  maxItems: 40,              // ingredients in one meal
  itemNameChars: 80,
  itemAmountChars: 60,
  itemCalories: 10_000,
  addsPerDay: 80,            // meals one account can log in 24 hours
  userPhotoBytes: 20e9,      // photos one account can keep (the drive is 4.5 TB)
  apiPerDay: 200,            // API calls in 24 hours, all accounts together
};
const ID = /^[a-f0-9]{24}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function initMealsTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS meals (
      id TEXT PRIMARY KEY,
      uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
      date TEXT NOT NULL,              -- the person's own day, YYYY-MM-DD
      eaten_at TEXT NOT NULL,          -- ISO time from the phone
      created_at TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL,            -- waiting | done | failed
      is_food INTEGER,
      title TEXT,
      calories INTEGER,
      items TEXT,                      -- JSON [{name, amount, calories}] (ingredients; older rows: portion)
      confidence TEXT,
      comment TEXT,
      calories_edited INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      analyzed_at TEXT,
      analyzed_by TEXT,                -- model name, or 'claude-task'
      photo_bytes INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS meals_by_user_date ON meals (uid, date);
    CREATE INDEX IF NOT EXISTS meals_by_status ON meals (status);
  `);
  // Added Dec 1, 2026 (several photos per meal). Existing rows have one photo.
  const columns = db.prepare('PRAGMA table_info(meals)').all().map((c) => c.name);
  if (!columns.includes('photos')) db.exec('ALTER TABLE meals ADD COLUMN photos INTEGER NOT NULL DEFAULT 1');
}

function ownerUids(db) {
  const emails = String(process.env.MEAL_OWNER_EMAILS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (emails.length) return db.prepare(`SELECT uid FROM users WHERE email IN (${emails.map(() => '?').join(',')})`).all(...emails).map((r) => r.uid);
  const r = db.prepare('SELECT uid FROM users ORDER BY created_at, rowid LIMIT 1').get();
  return r ? [r.uid] : [];
}

const toInt = (v, max) => Math.max(0, Math.min(max, Math.round(Number(v) || 0)));

// Where an ingredient's calories came from (Dec 3, 2026): Claude's "label", "note", "history" or "estimate", or
// "you" when the person typed or changed them. Older ingredients have none.
const SOURCES = ['label', 'note', 'history', 'estimate', 'you'];

// One ingredient, trimmed. Accepts "amount" or the older "portion". Returns null when it has no name.
function cleanItem(it) {
  if (!it || typeof it !== 'object') return null;
  const name = String(it.name || '').trim().slice(0, LIMITS.itemNameChars);
  if (!name) return null;
  const out = { name, amount: String(it.amount ?? it.portion ?? '').trim().slice(0, LIMITS.itemAmountChars), calories: toInt(it.calories, LIMITS.itemCalories) };
  if (SOURCES.includes(it.source)) out.source = it.source;
  return out;
}

// The person's past foods, for Claude: so a food they've had before (the same brand, the same kind) gets the
// calories settled then instead of a new guess. One line per food (newest first; the most trusted entry of each:
// calories they set > from a label or their note > reused from history > Claude's estimate), plus their notes on
// past meals, where brands are often named. Text, or '' when there's no history yet.
const HISTORY = { meals: 2000, foods: 300, notes: 40 };
function mealHistory(db, uid, excludeId = '') {
  const rows = db.prepare(`SELECT id, date, title, note, items, calories_edited FROM meals
    WHERE uid = ? AND id != ? AND status = 'done' AND COALESCE(is_food, 1) != 0 ORDER BY date DESC, eaten_at DESC LIMIT ?`).all(uid, excludeId, HISTORY.meals);
  const rank = { you: 4, label: 3, note: 3, history: 2, estimate: 1 };
  const tag = { you: 'you set', label: 'label', note: 'note', history: 'history', estimate: 'estimate' };
  const day = (d) => new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  const oneLine = (t) => String(t || '').replace(/\s+/g, ' ').replace(/\|/g, '/').trim();
  const foods = new Map();
  for (const r of rows) {
    let items = [];
    try { items = JSON.parse(r.items || '[]'); } catch { /* none */ }
    for (const raw of Array.isArray(items) ? items : []) {
      const it = cleanItem(raw);
      if (!it) continue;
      const source = it.source || (r.calories_edited ? 'you' : 'estimate'); // ingredients from before sources
      const key = it.name.toLowerCase().replace(/\s+/g, ' ');
      const have = foods.get(key);
      if (!have || rank[source] > have.rank) foods.set(key, { ...it, source, rank: rank[source], date: r.date, title: r.title, seen: have ? have.seen : foods.size });
    }
  }
  const list = [...foods.values()].sort((a, b) => a.seen - b.seen).slice(0, HISTORY.foods);
  const notes = rows.filter((r) => r.note && r.note.trim()).slice(0, HISTORY.notes);
  if (!list.length && !notes.length) return '';
  let text = '';
  if (list.length) {
    text += 'Foods from my past meals, newest first (name | amount | calories | how the calories were settled | when). ' +
      '"you set" = I typed or corrected them; "label" or "note" = from a label, a menu or my note; "history" = reused from an earlier meal; "estimate" = estimated from photos.\n' +
      list.map((f) => `- ${oneLine(f.name)} | ${oneLine(f.amount) || '?'} | ${f.calories} cal | ${tag[f.source]} | ${day(f.date)}, in "${oneLine(f.title)}"`).join('\n');
  }
  if (notes.length) text += `${text ? '\n\n' : ''}My notes on past meals:\n` + notes.map((r) => `- ${day(r.date)}, ${oneLine(r.title)}: "${oneLine(r.note)}"`).join('\n');
  return text;
}
const sumCalories = (items) => items.reduce((t, it) => t + it.calories, 0);

// Claude's answer (from Claude Code, the API or the scheduled task), checked and trimmed before it is saved.
// The ingredient list is "ingredients" (or "items" in older answers); when there is one, calories = its sum.
function cleanResult(out) {
  if (!out || typeof out !== 'object' || Array.isArray(out)) throw new Error('The answer must be a JSON object.');
  const isFood = out.is_food !== false && out.isFood !== false;
  const list = Array.isArray(out.ingredients) ? out.ingredients : Array.isArray(out.items) ? out.items : [];
  const items = isFood ? list.slice(0, LIMITS.maxItems).map(cleanItem).filter(Boolean) : [];
  if (isFood && !items.length && typeof out.calories !== 'number') throw new Error('The answer needs "ingredients" (or a "calories" number).');
  return {
    isFood,
    title: String(out.title || (isFood ? 'Meal' : 'Not food')).slice(0, LIMITS.titleChars),
    calories: !isFood ? 0 : items.length ? sumCalories(items) : toInt(out.calories, 20000),
    items,
    confidence: ['high', 'medium', 'low'].includes(out.confidence) ? out.confidence : 'medium',
    comment: String(out.comment || '').slice(0, 400),
  };
}

function finishMeal(db, id, result, by) {
  const r = cleanResult(result);
  return db.prepare(`UPDATE meals SET status = 'done', is_food = ?, title = ?, calories = ?, items = ?, confidence = ?, comment = ?,
      calories_edited = 0, error = NULL, analyzed_at = ?, analyzed_by = ? WHERE id = ? AND status = 'waiting'`)
    .run(r.isFood ? 1 : 0, r.title, r.calories, JSON.stringify(r.items), r.confidence, r.comment, new Date().toISOString(), String(by || '').slice(0, 60), id).changes;
}
function failMeal(db, id, message) {
  return db.prepare(`UPDATE meals SET status = 'failed', error = ? WHERE id = ? AND status = 'waiting'`)
    .run(String(message || 'Claude couldn\'t read this photo.').slice(0, 300), id).changes;
}

function view(r) {
  let items = [];
  try { items = r.items ? JSON.parse(r.items) : []; } catch { /* keep [] */ }
  items = Array.isArray(items) ? items.map(cleanItem).filter(Boolean) : []; // older rows: portion -> amount
  return {
    id: r.id, date: r.date, eatenAt: r.eaten_at, note: r.note, status: r.status, photos: Math.max(1, r.photos || 1),
    isFood: r.is_food === null ? null : !!r.is_food, title: r.title, calories: r.calories, items,
    confidence: r.confidence, comment: r.comment, caloriesEdited: !!r.calories_edited, error: r.error, analyzedAt: r.analyzed_at,
  };
}

// The server side: /api/meals routes plus the optional API reader.
function createMeals({ db, dataDir, log, ApiError, readJson, send, analyze }) {
  initMealsTable(db);
  const MEALS_DIR = path.join(dataDir, 'meals');
  const SQL = {
    list: db.prepare('SELECT * FROM meals WHERE uid = ? ORDER BY date, eaten_at'),
    get: db.prepare('SELECT * FROM meals WHERE id = ? AND uid = ?'),
    byId: db.prepare('SELECT * FROM meals WHERE id = ?'),
    add: db.prepare(`INSERT INTO meals (id, uid, date, eaten_at, created_at, note, status, photo_bytes, photos) VALUES (?, ?, ?, ?, ?, ?, 'waiting', ?, ?)`),
    photoBytes: db.prepare('SELECT COALESCE(SUM(photo_bytes), 0) AS n FROM meals WHERE uid = ?'),
    del: db.prepare('DELETE FROM meals WHERE id = ? AND uid = ?'),
    waiting: db.prepare(`SELECT id FROM meals WHERE status = 'waiting' ORDER BY created_at`),
    requeue: db.prepare(`UPDATE meals SET status = 'waiting', error = NULL WHERE id = ? AND uid = ?`),
  };

  // Never create folders above DATA_DIR: if the drive were unplugged, that would quietly put files on the Mac's own disk.
  function userDir(uid, create) {
    const dir = path.join(MEALS_DIR, uid);
    if (create) {
      if (!fs.existsSync(dataDir)) throw new ApiError(503, 'unavailable', 'The Mac\'s storage drive isn\'t connected right now.');
      if (!fs.existsSync(MEALS_DIR)) fs.mkdirSync(MEALS_DIR, { mode: 0o700 });
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { mode: 0o700 });
    }
    return dir;
  }
  // Photo n of a meal (1-based). The first keeps the original names, so meals from before several photos still work.
  const photoName = (id, n, thumb) => `${id}${n > 1 ? `-${n}` : ''}${thumb ? '-thumb' : ''}.jpg`;
  const photoFile = (uid, id, n, thumb) => path.join(userDir(uid, false), photoName(id, n, thumb));

  function decodeJpeg(b64, max, what) {
    if (typeof b64 !== 'string' || !b64) throw new ApiError(400, 'invalid-argument', `No ${what} was sent.`);
    const buf = Buffer.from(b64.replace(/^data:image\/jpeg;base64,/, ''), 'base64');
    if (buf.length > max) throw new ApiError(413, 'resource-exhausted', `That ${what} is too big.`);
    if (buf.length < 100 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) throw new ApiError(400, 'invalid-argument', `That ${what} isn't a JPEG picture.`);
    return buf;
  }
  function writeAtomic(file, buf) {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, buf, { mode: 0o600 });
    fs.renameSync(tmp, file);
  }
  function removeFiles(uid, id, count = LIMITS.maxPhotos) {
    for (let n = 1; n <= Math.max(count, 1); n++) {
      for (const thumb of [false, true]) { try { fs.unlinkSync(photoFile(uid, id, n, thumb)); } catch { /* already gone */ } }
    }
  }
  // Every photo of a meal, in order (the ones still on the drive).
  function readPhotos(row) {
    const out = [];
    for (let n = 1; n <= Math.max(1, row.photos || 1); n++) {
      try { out.push(fs.readFileSync(photoFile(row.uid, row.id, n, false))); } catch (e) { log('meal photo missing', row.id, n, e.code); }
    }
    return out;
  }
  function isOwner(uid) { return ownerUids(db).includes(uid); }

  // ---- the API reader (only when the Mac has a working key; otherwise photos wait for the scheduled task)
  const queue = [];
  let running = 0, loggedNoKey = false;
  const apiCalls = [];
  function enqueue(id) { if (analyze && !queue.includes(id)) { queue.push(id); pump(); } }
  function pump() {
    while (running < 2 && queue.length) {
      const id = queue.shift();
      running += 1;
      readOne(id).catch((e) => log('meal reader error', id, e && e.message)).finally(() => { running -= 1; pump(); });
    }
  }
  async function readOne(id) {
    const row = SQL.byId.get(id);
    if (!row || row.status !== 'waiting' || !isOwner(row.uid)) return;
    const now = Date.now();
    while (apiCalls.length && apiCalls[0] < now - 864e5) apiCalls.shift();
    if (apiCalls.length >= LIMITS.apiPerDay) return; // the scheduled task picks it up
    const photos = readPhotos(row);
    if (!photos.length) return;
    apiCalls.push(now);
    try {
      const r = await analyze(photos, { note: row.note, history: mealHistory(db, row.uid, row.id) });
      if (finishMeal(db, id, r, r.model)) log('meal read by Claude', id, `(${photos.length} photo${photos.length === 1 ? '' : 's'})`, cleanResult(r).calories, 'calories');
      loggedNoKey = false;
    } catch (e) {
      // Any API problem leaves the photo waiting; the scheduled Claude task reads it instead.
      if (e.code === 'no-key' || e.code === 'bad-key') {
        if (!loggedNoKey) { log('meal reader: Claude isn\'t signed in on the Mac and there is no working API key; photos wait:', e.message); loggedNoKey = true; }
      } else log('meal reader: API could not read', id, '-', e.code || '', e.message);
    }
  }
  function resume() {
    if (!analyze) return;
    for (const r of SQL.waiting.all()) enqueue(r.id);
  }
  // Photos left waiting (Claude wasn't signed in, or was busy) are tried again every few minutes, as soon as
  // something can read them; the scheduled task still picks up whatever is left.
  if (analyze) {
    setInterval(async () => {
      try { if (SQL.waiting.all().length && (!analyze.available || await analyze.available())) resume(); } catch {}
    }, +(process.env.MEAL_RETRY_MS || 5 * 60_000)).unref();
  }

  async function handle(req, res, route, s) {
    let m;
    if (route === 'meals' && req.method === 'GET') {
      if (!isOwner(s.uid)) return send(res, 200, { enabled: false, meals: [] });
      // reader: 'api' when photos are read within seconds, 'task' when they wait for the scheduled Claude task
      return send(res, 200, { enabled: true, reader: analyze && !loggedNoKey ? 'api' : 'task', meals: SQL.list.all(s.uid).map(view) });
    }
    if (route === 'meals' && req.method === 'POST') {
      if (!isOwner(s.uid)) throw new ApiError(403, 'permission-denied', 'Meal photos are only turned on for the Mac\'s owner.');
      const body = await readJson(req, LIMITS.bodyBytes);
      const date = String(body.date || '');
      if (!DATE.test(date) || Number.isNaN(Date.parse(date + 'T12:00:00Z'))) throw new ApiError(400, 'invalid-argument', 'That date doesn\'t look right.');
      const eaten = new Date(String(body.eatenAt || ''));
      const eatenAt = Number.isNaN(eaten.getTime()) ? new Date().toISOString() : eaten.toISOString();
      const note = String(body.note || '').trim().slice(0, LIMITS.noteChars);
      // photos: [{photo, thumb}] (1 to 6, in order). An app page loaded before Dec 1, 2026 sends one photo + thumb.
      const sent = Array.isArray(body.photos) ? body.photos : body.photo !== undefined ? [{ photo: body.photo, thumb: body.thumb }] : [];
      if (!sent.length) throw new ApiError(400, 'invalid-argument', 'No photo was sent.');
      if (sent.length > LIMITS.maxPhotos) throw new ApiError(400, 'invalid-argument', `One meal can have up to ${LIMITS.maxPhotos} photos.`);
      const many = sent.length > 1;
      const pics = sent.map((p, i) => ({
        photo: decodeJpeg(p && p.photo, LIMITS.photoBytes, many ? `photo (number ${i + 1})` : 'photo'),
        thumb: p && p.thumb ? decodeJpeg(p.thumb, LIMITS.thumbBytes, 'thumbnail') : null,
      }));
      const bytes = pics.reduce((t, p) => t + p.photo.length + (p.thumb ? p.thumb.length : 0), 0);
      if (bytes > LIMITS.mealBytes) throw new ApiError(413, 'resource-exhausted', 'Those photos are too big together. Try fewer photos.');
      if (SQL.photoBytes.get(s.uid).n + bytes > LIMITS.userPhotoBytes) throw new ApiError(413, 'resource-exhausted', 'This account is out of space for photos on the Mac.');
      const recent = db.prepare('SELECT COUNT(*) AS n FROM meals WHERE uid = ? AND created_at > ?').get(s.uid, new Date(Date.now() - 864e5).toISOString()).n;
      if (recent >= LIMITS.addsPerDay) throw new ApiError(429, 'resource-exhausted', 'That\'s a lot of meals for one day. Try again tomorrow.');
      const id = crypto.randomBytes(12).toString('hex');
      const dir = userDir(s.uid, true);
      try {
        pics.forEach((p, i) => {
          writeAtomic(path.join(dir, photoName(id, i + 1, false)), p.photo);
          if (p.thumb) writeAtomic(path.join(dir, photoName(id, i + 1, true)), p.thumb);
        });
        SQL.add.run(id, s.uid, date, eatenAt, new Date().toISOString(), note, bytes, pics.length);
      } catch (e) {
        removeFiles(s.uid, id, pics.length); // no half-saved meals
        throw e;
      }
      log('meal added', id, 'for', s.uid, `(${pics.length} photo${many ? 's' : ''}, ${Math.round(bytes / 1024)} KB)`);
      enqueue(id);
      return send(res, 200, { meal: view(SQL.byId.get(id)) });
    }
    if ((m = route.match(/^meals\/([^/]+)\/photo$/)) && (req.method === 'GET' || req.method === 'HEAD')) {
      const id = m[1];
      const row = ID.test(id) && SQL.get.get(id, s.uid);
      if (!row) throw new ApiError(404, 'not-found', 'No such photo.');
      const params = new URL(req.url, 'http://x').searchParams;
      const wantThumb = params.get('size') === 'thumb';
      const n = params.has('n') ? Number(params.get('n')) : 1; // ?n=2 for the meal's second photo
      if (!Number.isInteger(n) || n < 1 || n > Math.max(1, row.photos || 1)) throw new ApiError(404, 'not-found', 'No such photo.');
      let file = photoFile(s.uid, id, n, wantThumb);
      if (wantThumb && !fs.existsSync(file)) file = photoFile(s.uid, id, n, false);
      let size;
      try { size = fs.statSync(file).size; } catch { throw new ApiError(404, 'not-found', 'That photo is missing on the Mac.'); }
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': size, 'Cache-Control': 'private, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff' });
      if (req.method === 'HEAD') return res.end();
      return fs.createReadStream(file).pipe(res);
    }
    // Analyze again, optionally with a new note (it replaces the old one) and more photos (added after the others,
    // up to maxPhotos in all): the brand, the label, the menu, how much was eaten.
    if ((m = route.match(/^meals\/([^/]+)\/analyze$/)) && req.method === 'POST') {
      const id = m[1];
      const row = ID.test(id) && SQL.get.get(id, s.uid);
      if (!row) throw new ApiError(404, 'not-found', 'No such meal.');
      const body = await readJson(req, LIMITS.bodyBytes);
      const sets = [], args = [];
      if (body.note !== undefined && body.note !== null) { sets.push('note = ?'); args.push(String(body.note).trim().slice(0, LIMITS.noteChars)); }
      const sent = Array.isArray(body.photos) ? body.photos : [];
      const have = Math.max(1, row.photos || 1);
      let added = 0;
      if (sent.length) {
        if (have + sent.length > LIMITS.maxPhotos) {
          throw new ApiError(400, 'invalid-argument', `One meal can have up to ${LIMITS.maxPhotos} photos. This one has ${have}, so you can add ${Math.max(0, LIMITS.maxPhotos - have)} more.`);
        }
        const pics = sent.map((p, i) => ({
          photo: decodeJpeg(p && p.photo, LIMITS.photoBytes, sent.length > 1 ? `photo (number ${i + 1})` : 'photo'),
          thumb: p && p.thumb ? decodeJpeg(p.thumb, LIMITS.thumbBytes, 'thumbnail') : null,
        }));
        const bytes = pics.reduce((t, p) => t + p.photo.length + (p.thumb ? p.thumb.length : 0), 0);
        if ((row.photo_bytes || 0) + bytes > LIMITS.mealBytes) throw new ApiError(413, 'resource-exhausted', 'Those photos are too big together. Try fewer photos.');
        if (SQL.photoBytes.get(s.uid).n + bytes > LIMITS.userPhotoBytes) throw new ApiError(413, 'resource-exhausted', 'This account is out of space for photos on the Mac.');
        const dir = userDir(s.uid, true);
        try {
          pics.forEach((p, i) => {
            writeAtomic(path.join(dir, photoName(id, have + i + 1, false)), p.photo);
            if (p.thumb) writeAtomic(path.join(dir, photoName(id, have + i + 1, true)), p.thumb);
          });
        } catch (e) {
          pics.forEach((p, i) => { for (const t of [false, true]) { try { fs.unlinkSync(photoFile(s.uid, id, have + i + 1, t)); } catch {} } });
          throw e;
        }
        added = pics.length;
        sets.push('photos = ?', 'photo_bytes = photo_bytes + ?'); args.push(have + added, bytes);
      }
      if (sets.length) db.prepare(`UPDATE meals SET ${sets.join(', ')} WHERE id = ? AND uid = ?`).run(...args, id, s.uid);
      SQL.requeue.run(id, s.uid);
      log('meal analyzed again', id, added ? `(+${added} photo${added === 1 ? '' : 's'})` : '', body.note !== undefined ? '(note)' : '');
      enqueue(id);
      return send(res, 200, { meal: view(SQL.get.get(id, s.uid)) });
    }
    if ((m = route.match(/^meals\/([^/]+)$/)) && req.method === 'PATCH') {
      const id = m[1];
      const row = ID.test(id) && SQL.get.get(id, s.uid);
      if (!row) throw new ApiError(404, 'not-found', 'No such meal.');
      const body = await readJson(req, 64_000);
      const sets = [], args = [];
      let hasItems = (() => { try { const v = JSON.parse(row.items || '[]'); return Array.isArray(v) && v.length > 0; } catch { return false; } })();
      if (body.items !== undefined) {
        // The person's own ingredient list. The total becomes its sum; an empty list keeps (or takes) a typed total.
        if (!Array.isArray(body.items) || body.items.length > LIMITS.maxItems) throw new ApiError(400, 'invalid-argument', `Up to ${LIMITS.maxItems} ingredients.`);
        const items = [];
        for (const it of body.items) {
          const n = Number(it && it.calories);
          if (!it || !String(it.name || '').trim()) throw new ApiError(400, 'invalid-argument', 'Every ingredient needs a name.');
          if (!Number.isFinite(n) || n < 0 || n > LIMITS.itemCalories) throw new ApiError(400, 'invalid-argument', `Ingredient calories must be a number from 0 to ${LIMITS.itemCalories.toLocaleString('en-US')}.`);
          items.push(cleanItem(it));
        }
        // An ingredient left as it was keeps where its calories came from; a changed or new one is the person's own.
        let before = [];
        try { before = JSON.parse(row.items || '[]').map(cleanItem).filter(Boolean); } catch { /* none */ }
        for (const it of items) {
          const same = before.find((b) => b.name.toLowerCase() === it.name.toLowerCase() && b.amount === it.amount && b.calories === it.calories);
          if (same && same.source) it.source = same.source; else if (same) delete it.source; else it.source = 'you';
        }
        sets.push('items = ?'); args.push(JSON.stringify(items));
        hasItems = items.length > 0;
        if (hasItems) {
          sets.push('calories = ?', 'calories_edited = 1', "status = 'done'", 'error = NULL', 'is_food = 1');
          args.push(sumCalories(items));
          if (!row.title && body.title === undefined) { sets.push('title = ?'); args.push('Meal'); }
        }
      }
      if (body.calories !== undefined && hasItems) {
        // A total typed over a list of ingredients would no longer match it: the total follows the ingredients.
        if (body.items === undefined) throw new ApiError(400, 'invalid-argument', 'This meal has a list of ingredients, so its total is their sum. Change an ingredient\'s calories instead.');
      } else if (body.calories !== undefined) {
        const n = Number(body.calories);
        if (!Number.isFinite(n) || n < 0 || n > 20000) throw new ApiError(400, 'invalid-argument', 'Calories must be a number from 0 to 20,000.');
        sets.push('calories = ?', 'calories_edited = 1', "status = 'done'", 'error = NULL');
        args.push(Math.round(n));
        if (!row.title) { sets.push('title = ?'); args.push('Meal'); }
      }
      if (body.title !== undefined) {
        const t = String(body.title).trim().slice(0, LIMITS.titleChars);
        if (!t) throw new ApiError(400, 'invalid-argument', 'The name can\'t be empty.');
        sets.push('title = ?'); args.push(t);
      }
      if (body.date !== undefined) {
        const date = String(body.date);
        const parsed = new Date(date + 'T12:00:00Z');
        if (!DATE.test(date) || Number.isNaN(parsed.getTime()) || !parsed.toISOString().startsWith(date + 'T')) {
          throw new ApiError(400, 'invalid-argument', 'That date doesn\'t look right.');
        }
        sets.push('date = ?'); args.push(date);
        if (body.eatenAt !== undefined) {
          const eatenAt = new Date(String(body.eatenAt));
          if (Number.isNaN(eatenAt.getTime())) throw new ApiError(400, 'invalid-argument', 'That meal time doesn\'t look right.');
          sets.push('eaten_at = ?'); args.push(eatenAt.toISOString());
        }
      }
      if (sets.length) db.prepare(`UPDATE meals SET ${sets.join(', ')} WHERE id = ? AND uid = ?`).run(...args, id, s.uid);
      return send(res, 200, { meal: view(SQL.get.get(id, s.uid)) });
    }
    if ((m = route.match(/^meals\/([^/]+)$/)) && req.method === 'DELETE') {
      const id = m[1];
      if (!ID.test(id) || !SQL.get.get(id, s.uid)) throw new ApiError(404, 'not-found', 'No such meal.');
      SQL.del.run(id, s.uid);
      removeFiles(s.uid, id);
      log('meal deleted', id);
      return send(res, 200, { ok: true });
    }
    throw new ApiError(404, 'not-found', 'Not found.');
  }

  // When an account is deleted: its rows go with it (ON DELETE CASCADE); this removes its photo folder.
  function removeUser(uid) {
    if (!/^[a-f0-9]{16,64}$/.test(uid)) return;
    try { fs.rmSync(path.join(MEALS_DIR, uid), { recursive: true, force: true }); } catch (e) { log('could not remove meal photos for', uid, e.message); }
  }

  return { handle, resume, removeUser, MEALS_DIR };
}

module.exports = { createMeals, initMealsTable, ownerUids, cleanResult, finishMeal, failMeal, view, mealHistory, LIMITS };
