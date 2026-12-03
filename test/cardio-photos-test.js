// Cardio photos on the Mac's server (server/cardio-photos.js): add, read (full and thumbnail), delete, only your own,
// the limits, and the sweep that removes photos no cardio entry mentions. Uses a throwaway data folder.
// Run: node test/cardio-photos-test.js
const fs = require('fs');
const os = require('os');
const path = require('path');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'workout-cardio-photos-test-'));
process.env.DATA_DIR = DATA;
const { start, sweepCardioPhotos } = require('../server/server.js');

const fails = [];
const check = (name, ok, detail) => { if (!ok) fails.push(name); console.log(`${ok ? 'pass' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : '\n      ' + JSON.stringify(detail).slice(0, 400)}`); };
const jpeg = (n, fill = 7) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(n, fill)]);

(async () => {
  const server = await start(0, '127.0.0.1');
  const ORIGIN = `http://127.0.0.1:${server.address().port}`;
  let ipN = 0;
  const client = () => {
    const ip = `100.64.2.${++ipN}`;
    let cookie = '';
    return async (method, route, body) => {
      const headers = { 'X-Forwarded-For': ip, 'X-Forwarded-Proto': 'https', 'X-Workout-Client': '1', 'X-Base-Path': '/workout/' };
      if (cookie) headers.Cookie = cookie;
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      const res = await fetch(ORIGIN + '/api/' + route, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      const set = res.headers.get('set-cookie');
      if (set) { const v = set.split(';')[0]; cookie = /=$/.test(v) ? '' : v; }
      const type = res.headers.get('content-type') || '';
      if (type.startsWith('image/')) return { status: res.status, type, bytes: Buffer.from(await res.arrayBuffer()) };
      let json = null; try { json = await res.json(); } catch {}
      return { status: res.status, json, code: json && json.error && json.error.code };
    };
  };
  const dirOf = (uid) => path.join(DATA, 'cardio-photos', uid);

  try {
    const me = client(), other = client();
    let r = await me('POST', 'auth/signup', { email: 'runner@example.com', password: 'secret123' });
    const uid = r.json.user.uid;
    r = await other('POST', 'auth/signup', { email: 'other@example.com', password: 'secret123' });
    const otherUid = r.json.user.uid;

    r = await client()('POST', 'cardio-photos', { photo: jpeg(500).toString('base64') });
    check('signed out: refused', r.status === 401, r);

    // ---- add one: full photo + thumbnail
    const photo = jpeg(150_000), thumb = jpeg(15_000, 9);
    r = await me('POST', 'cardio-photos', { photo: photo.toString('base64'), thumb: thumb.toString('base64') });
    check('a photo is saved and gets an id', r.status === 200 && /^[a-f0-9]{24}$/.test(r.json.id), r);
    const id1 = r.json.id;
    check('the files are on the drive, private to the server', fs.existsSync(path.join(dirOf(uid), id1 + '.jpg')) && fs.existsSync(path.join(dirOf(uid), id1 + '-thumb.jpg'))
      && (fs.statSync(path.join(dirOf(uid), id1 + '.jpg')).mode & 0o077) === 0);
    r = await me('GET', 'cardio-photos/' + id1);
    check('the full photo comes back as sent', r.status === 200 && r.type === 'image/jpeg' && r.bytes.equals(photo), { status: r.status, len: r.bytes && r.bytes.length });
    r = await me('GET', 'cardio-photos/' + id1 + '?size=thumb');
    check('so does the thumbnail', r.status === 200 && r.bytes.equals(thumb));
    r = await me('POST', 'cardio-photos', { photo: jpeg(80_000, 3).toString('base64') });
    const id2 = r.json && r.json.id;
    r = await me('GET', 'cardio-photos/' + id2 + '?size=thumb');
    check('no thumbnail sent: the thumbnail is the photo', r.status === 200 && r.bytes.length === 80_004, r.status);

    // ---- only your own
    r = await other('GET', 'cardio-photos/' + id1);
    check('another account can\'t see it', r.status === 404, r.status);
    r = await other('DELETE', 'cardio-photos/' + id1);
    check('or delete it', r.status === 200 && fs.existsSync(path.join(dirOf(uid), id1 + '.jpg')));
    r = await me('GET', 'cardio-photos/..%2F..%2Fworkout.db');
    check('paths outside the folder are refused', r.status === 404 || r.status === 400, r.status);

    // ---- what is refused
    r = await me('POST', 'cardio-photos', { photo: Buffer.from('<svg/>' + 'x'.repeat(200)).toString('base64') });
    check('not a JPEG: refused', r.status === 400 && /JPEG/.test(r.json.error.message), r);
    r = await me('POST', 'cardio-photos', {});
    check('no photo: refused', r.status === 400, r);
    r = await me('POST', 'cardio-photos', { photo: jpeg(8_100_000).toString('base64') });
    check('too big: refused', r.status === 413, r.status);

    // ---- delete
    r = await me('DELETE', 'cardio-photos/' + id2);
    check('deleting removes the files', r.status === 200 && !fs.existsSync(path.join(dirOf(uid), id2 + '.jpg')) && !fs.existsSync(path.join(dirOf(uid), id2 + '-thumb.jpg')));
    r = await me('GET', 'cardio-photos/' + id2);
    check('and it\'s gone', r.status === 404);
    r = await me('DELETE', 'cardio-photos/' + id2);
    check('deleting twice is fine', r.status === 200);

    // ---- the sweep: photos no cardio entry mentions go after 2 days; mentioned ones stay
    r = await me('POST', 'cardio-photos', { photo: jpeg(1000).toString('base64') });
    const unused = r.json.id;
    r = await other('POST', 'cardio-photos', { photo: jpeg(1000).toString('base64') });
    const otherUnused = r.json.id; // the other account has no progress document: never deleted blind
    const progress = { workoutDataByDate: { '2026-12-02': { treadmill: { calories: 300, workouts: [{ m: 30, s: 3.5, g: 7.5, calories: 300, at: '2026-12-02T15:00:00.000Z', photos: [id1] }] } } } };
    r = await me('PUT', `doc/users/${uid}/progress/data`, { data: progress });
    check('the progress document is saved', r.status === 200, r);
    check('nothing is swept before 2 days', sweepCardioPhotos(Date.now()) === 0 && fs.existsSync(path.join(dirOf(uid), unused + '.jpg')));
    const removed = sweepCardioPhotos(Date.now() + 3 * 864e5);
    check('after 2 days the unused photo is swept', removed === 1 && !fs.existsSync(path.join(dirOf(uid), unused + '.jpg')), removed);
    r = await me('GET', 'cardio-photos/' + id1);
    check('the photo an entry uses stays', r.status === 200);
    check('an account whose progress can\'t be read keeps its photos', fs.existsSync(path.join(dirOf(otherUid), otherUnused + '.jpg')));

    // ---- deleting the account removes its photos
    r = await me('DELETE', 'auth/account');
    check('deleting the account removes its photo folder', r.status === 200 && !fs.existsSync(dirOf(uid)), r.status);
  } catch (e) {
    console.error(e);
    fails.push('crashed');
  } finally {
    server.close();
    fs.rmSync(DATA, { recursive: true, force: true });
    console.log(fails.length ? `\n${fails.length} FAILED: ${fails.join('; ')}` : '\nAll cardio photo checks passed.');
    process.exit(fails.length ? 1 : 0);
  }
})();
