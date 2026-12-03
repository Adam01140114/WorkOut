// Cardio photos for the Tailscale copy of the app: a picture of the treadmill screen, the trail, the gym, added to a
// cardio log entry (like the photos of a meal, but nobody reads them: they are just kept with the entry).
// Used by server.js (the /api/cardio-photos routes).
//
// How it fits together:
//   - The phone resizes each photo (at most 1568px on the long side) and makes a 480px square thumbnail, then sends
//     both here as soon as the photo is picked. The answer is the photo's id.
//   - The app keeps the ids in the cardio entry itself: workoutDataByDate[day][cardio].workouts[i].photos = [id, ...]
//     in the progress document (users/{uid}/progress/data), so the entry and its photos travel together.
//   - Removing a photo from an entry, or closing the log screen without logging, deletes it here.
//   - Last-resort net: a photo that no progress document mentions 2 days after it was sent (the app was closed in the
//     middle of logging, say) is removed by sweep(). A photo whose id appears anywhere in the progress document is
//     never removed, and nothing is removed for an account whose progress document can't be read.
//
// Storage (under DATA_DIR, on the VCR Drive):
//   cardio_photos table in workout.db: id, uid, created_at, bytes
//   cardio-photos/{uid}/{id}.jpg and {id}-thumb.jpg
// Every account on the Mac can use them (no Claude reads them), within the limits below.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const LIMITS = {
  bodyBytes: 12_000_000,     // one upload: photo + thumbnail as base64 JSON
  photoBytes: 8_000_000,
  thumbBytes: 600_000,
  addsPerDay: 150,           // photos one account can add in 24 hours
  userPhotoBytes: 5e9,       // cardio photos one account can keep
  keepUnusedMs: 2 * 864e5,   // a photo no entry mentions is removed after this long
};
const ID = /^[a-f0-9]{24}$/;

function initCardioPhotosTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS cardio_photos (
      id TEXT PRIMARY KEY,
      uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      bytes INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS cardio_photos_by_user ON cardio_photos (uid, created_at);
  `);
}

function createCardioPhotos({ db, dataDir, log, ApiError, readJson, send }) {
  initCardioPhotosTable(db);
  const DIR = path.join(dataDir, 'cardio-photos');
  const SQL = {
    get: db.prepare('SELECT * FROM cardio_photos WHERE id = ? AND uid = ?'),
    add: db.prepare('INSERT INTO cardio_photos (id, uid, created_at, bytes) VALUES (?, ?, ?, ?)'),
    del: db.prepare('DELETE FROM cardio_photos WHERE id = ? AND uid = ?'),
    bytes: db.prepare('SELECT COALESCE(SUM(bytes), 0) AS n FROM cardio_photos WHERE uid = ?'),
    recent: db.prepare('SELECT COUNT(*) AS n FROM cardio_photos WHERE uid = ? AND created_at > ?'),
    older: db.prepare('SELECT id, uid FROM cardio_photos WHERE created_at < ? ORDER BY uid'),
    progress: db.prepare("SELECT data FROM docs WHERE uid = ? AND path = 'progress/data'"),
  };

  // Never create folders above DATA_DIR: if the drive were unplugged, that would quietly put files on the Mac's own disk.
  function userDir(uid, create) {
    const dir = path.join(DIR, uid);
    if (create) {
      if (!fs.existsSync(dataDir)) throw new ApiError(503, 'unavailable', 'The Mac\'s storage drive isn\'t connected right now.');
      if (!fs.existsSync(DIR)) fs.mkdirSync(DIR, { mode: 0o700 });
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { mode: 0o700 });
    }
    return dir;
  }
  const fileOf = (uid, id, thumb) => path.join(userDir(uid, false), `${id}${thumb ? '-thumb' : ''}.jpg`);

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
  function removeFiles(uid, id) {
    for (const thumb of [false, true]) { try { fs.unlinkSync(fileOf(uid, id, thumb)); } catch { /* already gone */ } }
  }

  async function handle(req, res, route, s) {
    let m;
    if (route === 'cardio-photos' && req.method === 'POST') {
      const body = await readJson(req, LIMITS.bodyBytes);
      const photo = decodeJpeg(body.photo, LIMITS.photoBytes, 'photo');
      const thumb = body.thumb ? decodeJpeg(body.thumb, LIMITS.thumbBytes, 'thumbnail') : null;
      const bytes = photo.length + (thumb ? thumb.length : 0);
      if (SQL.bytes.get(s.uid).n + bytes > LIMITS.userPhotoBytes) throw new ApiError(413, 'resource-exhausted', 'This account is out of space for photos on the Mac.');
      if (SQL.recent.get(s.uid, new Date(Date.now() - 864e5).toISOString()).n >= LIMITS.addsPerDay) {
        throw new ApiError(429, 'resource-exhausted', 'That\'s a lot of photos for one day. Try again tomorrow.');
      }
      const id = crypto.randomBytes(12).toString('hex');
      const dir = userDir(s.uid, true);
      try {
        writeAtomic(path.join(dir, `${id}.jpg`), photo);
        if (thumb) writeAtomic(path.join(dir, `${id}-thumb.jpg`), thumb);
        SQL.add.run(id, s.uid, new Date().toISOString(), bytes);
      } catch (e) {
        removeFiles(s.uid, id); // no half-saved photos
        throw e;
      }
      log('cardio photo added', id, 'for', s.uid, `(${Math.round(bytes / 1024)} KB)`);
      return send(res, 200, { id });
    }
    if ((m = route.match(/^cardio-photos\/([^/]+)$/)) && (req.method === 'GET' || req.method === 'HEAD')) {
      const id = m[1];
      if (!ID.test(id) || !SQL.get.get(id, s.uid)) throw new ApiError(404, 'not-found', 'No such photo.');
      const wantThumb = new URL(req.url, 'http://x').searchParams.get('size') === 'thumb';
      let file = fileOf(s.uid, id, wantThumb);
      if (wantThumb && !fs.existsSync(file)) file = fileOf(s.uid, id, false);
      let size;
      try { size = fs.statSync(file).size; } catch { throw new ApiError(404, 'not-found', 'That photo is missing on the Mac.'); }
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': size, 'Cache-Control': 'private, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff' });
      if (req.method === 'HEAD') return res.end();
      return fs.createReadStream(file).pipe(res);
    }
    if ((m = route.match(/^cardio-photos\/([^/]+)$/)) && req.method === 'DELETE') {
      const id = m[1];
      if (!ID.test(id) || !SQL.get.get(id, s.uid)) return send(res, 200, { ok: true }); // already gone
      SQL.del.run(id, s.uid);
      removeFiles(s.uid, id);
      log('cardio photo deleted', id);
      return send(res, 200, { ok: true });
    }
    throw new ApiError(404, 'not-found', 'Not found.');
  }

  // Remove photos that no cardio entry mentions, once they are older than keepUnusedMs (see the top of this file).
  function sweep(now = Date.now()) {
    let removed = 0;
    const docs = new Map();
    for (const r of SQL.older.all(new Date(now - LIMITS.keepUnusedMs).toISOString())) {
      if (!docs.has(r.uid)) { const d = SQL.progress.get(r.uid); docs.set(r.uid, d && typeof d.data === 'string' ? d.data : null); }
      const text = docs.get(r.uid);
      if (!text || text.includes(r.id)) continue; // unreadable progress: never delete blind
      SQL.del.run(r.id, r.uid);
      removeFiles(r.uid, r.id);
      removed += 1;
    }
    if (removed) log('cardio photos: removed', removed, 'that no entry uses');
    return removed;
  }

  // When an account is deleted: its rows go with it (ON DELETE CASCADE); this removes its photo folder.
  function removeUser(uid) {
    if (!/^[a-f0-9]{16,64}$/.test(uid)) return;
    try { fs.rmSync(path.join(DIR, uid), { recursive: true, force: true }); } catch (e) { log('could not remove cardio photos for', uid, e.message); }
  }

  return { handle, sweep, removeUser, DIR };
}

module.exports = { createCardioPhotos, initCardioPhotosTable, LIMITS };
