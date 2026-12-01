// Checks the Mac's own server (server/server.js): static files, accounts, documents, security, limits, backups.
// Uses a throwaway data folder; never touches the real one. Run: node test/local-server-test.js
const fs = require('fs');
const os = require('os');
const path = require('path');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'workout-server-test-'));
process.env.DATA_DIR = DATA;
process.env.MAX_ACCOUNTS = '6';
const { start } = require('../server/server.js');

const fails = [];
const check = (name, ok, detail) => { if (!ok) fails.push(name); console.log(`${ok ? 'pass' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : '\n      ' + JSON.stringify(detail)}`); };

(async () => {
  const server = await start(0, '127.0.0.1');
  const ORIGIN = `http://127.0.0.1:${server.address().port}`;
  let ipN = 0;
  // Each "client" gets its own address (as Funnel reports it) so rate limits don't spill between checks.
  const client = (ip = `100.64.0.${++ipN}`) => {
    let cookie = '';
    const c = async (method, route, body, extra = {}) => {
      // Like Funnel: it adds the client's address and X-Forwarded-Proto: https, and connects from 127.0.0.1.
      const headers = { 'X-Forwarded-For': `9.9.9.9, ${ip}`, 'X-Forwarded-Proto': 'https', 'X-Workout-Client': '1', 'X-Base-Path': '/workout/', ...extra };
      if (cookie) headers.Cookie = cookie;
      if (body !== undefined && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
      for (const k of Object.keys(headers)) if (headers[k] === null) delete headers[k];
      const res = await fetch(ORIGIN + '/api/' + route, { method, headers, body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)) });
      const set = res.headers.get('set-cookie');
      if (set) { c.lastSetCookie = set; const v = set.split(';')[0]; cookie = /=$/.test(v) ? '' : v; }
      let json = null; try { json = await res.json(); } catch {}
      return { status: res.status, json, code: json && json.error && json.error.code };
    };
    c.ip = ip;
    c.cookie = () => cookie;
    c.setCookie = (v) => { cookie = v; };
    return c;
  };
  const get = (p, init) => fetch(ORIGIN + p, init);

  try {
    // ---- static files ----
    const page = await (await get('/')).text();
    check('index.html loads local-backend.js instead of the Firebase SDK', page.includes('<script src="local-backend.js"></script>') && !page.includes('gstatic.com/firebasejs'));
    check('bare /workout gets a trailing slash before relative links load', page.indexOf('location.replace') < page.indexOf('local-backend.js'));
    check('the app code itself is unchanged', page.includes('firebase.initializeApp(firebaseConfig)'));
    check('local-backend.js is served', (await get('/local-backend.js')).status === 200);
    for (const p of ['/.git/config', '/server/server.js', '/test/ui-test.js', '/script.js', '/firestore.rules', '/..%2Fserver%2Fserver.js', '/%2e%2e/etc/passwd', '/README.md'])
      check(`not served: ${p}`, (await get(p)).status === 404);
    check('food.html is served', (await get('/food.html')).status === 200);

    // ---- sign up, sign in, sign out ----
    const a = client();
    let r = await a('GET', 'auth/me');
    check('signed out at first', r.status === 200 && r.json.user === null);
    r = await a('POST', 'auth/signup', { email: '  Alex@Example.com ', password: 'secret123' });
    check('sign up', r.status === 200 && r.json.user.email === 'alex@example.com' && /^[0-9a-f]{28}$/.test(r.json.user.uid), r);
    const uidA = r.json.user.uid;
    check('session cookie: HttpOnly, SameSite=Strict, Secure, only for /workout/api/', /HttpOnly/.test(a.lastSetCookie) && /SameSite=Strict/.test(a.lastSetCookie) && /Secure/.test(a.lastSetCookie) && /Path=\/workout\/api\//.test(a.lastSetCookie), a.lastSetCookie);
    r = await a('GET', 'auth/me');
    check('signed in after sign up', r.json.user && r.json.user.uid === uidA);
    check('the password is not stored in plain text', !fs.readFileSync(path.join(DATA, 'workout.db')).includes('secret123'));
    r = await client()('POST', 'auth/signup', { email: 'alex@example.com', password: 'other123' });
    check('the same email can\'t sign up twice (any case)', r.status === 409 && r.code === 'auth/email-already-in-use', r);
    r = await client()('POST', 'auth/signup', { email: 'bad', password: 'secret123' });
    check('bad email refused', r.code === 'auth/invalid-email');
    r = await client()('POST', 'auth/signup', { email: 'short@example.com', password: '12345' });
    check('password under 6 characters refused', r.code === 'auth/weak-password');
    r = await a('POST', 'auth/logout', {});
    check('sign out', r.status === 200 && (await a('GET', 'auth/me')).json.user === null && /Max-Age=0/.test(a.lastSetCookie));
    r = await a('POST', 'auth/login', { email: 'ALEX@example.com', password: 'wrong-pass' });
    check('wrong password', r.status === 400 && r.code === 'auth/wrong-password');
    r = await a('POST', 'auth/login', { email: 'nobody@example.com', password: 'secret123' });
    check('unknown email says so (so the app can copy from Firebase)', r.status === 404 && r.code === 'auth/user-not-found');
    r = await a('POST', 'auth/login', { email: 'alex@example.com', password: 'secret123' });
    check('sign in', r.status === 200 && r.json.user.uid === uidA);
    const local = client('127.0.0.1');
    await local('POST', 'auth/signup', { email: 'local@example.com', password: 'secret123' }, { Host: 'localhost:7791', 'X-Base-Path': '/', 'X-Forwarded-For': null, 'X-Forwarded-Proto': null });
    check('on localhost: no Secure flag, cookie path /api/', !/Secure/.test(local.lastSetCookie) && /Path=\/api\//.test(local.lastSetCookie), local.lastSetCookie);

    // ---- documents ----
    const U = `users/${uidA}`;
    r = await a('GET', `doc/${U}`);
    check('a missing document reads as not existing', r.status === 200 && r.json.exists === false);
    r = await a('PUT', `doc/${U}`, { data: { age: 30, weight: 176, when: '2026-11-30T10:00:00.000Z' } });
    check('set a document', r.status === 200);
    r = await a('PATCH', `doc/${U}`, { data: { weight: 175 } });
    r = await a('GET', `doc/${U}`);
    check('update merges fields', r.json.exists && r.json.data.age === 30 && r.json.data.weight === 175, r.json);
    r = await a('PATCH', `doc/${U}/progress/data`, { data: { x: 1 } });
    check('update of a missing document fails like Firestore', r.status === 404 && r.code === 'not-found');
    await a('PUT', `doc/${U}/progress/data`, { data: { weightByDate: { '2026-11-30': 175 } } });
    await a('PUT', `doc/${U}/images/img_a1`, { data: { dataUrl: 'data:image/jpeg;base64,AAA' } });
    await a('PUT', `doc/${U}/images/img_b2`, { data: { dataUrl: 'data:image/jpeg;base64,BBB' } });
    r = await a('GET', `list/${U}/images`);
    check('list a collection', r.status === 200 && r.json.docs.map(d => d.id).join() === 'img_a1,img_b2', r.json);
    await a('PUT', `doc/${U}/images/img_a1`, { data: { other: true }, merge: true });
    r = await a('GET', `doc/${U}/images/img_a1`);
    check('set with merge keeps other fields', r.json.data.dataUrl && r.json.data.other === true);
    await a('DELETE', `doc/${U}/images/img_b2`);
    r = await a('GET', `list/${U}/images`);
    check('delete a document', r.json.docs.length === 1);
    r = await a('PUT', `doc/${U}`, { data: [1, 2] });
    check('a document must be an object', r.status === 400);
    r = await a('GET', `doc/${U}/images`);
    check('collection path refused as a document', r.status === 400);

    // ---- who can see what ----
    const b = client();
    const uidB = (await b('POST', 'auth/signup', { email: 'bea@example.com', password: 'secret123' })).json.user.uid;
    r = await b('GET', `doc/${U}`);
    check('another account can\'t read your data', r.status === 403 && r.code === 'permission-denied');
    r = await b('PUT', `doc/${U}/progress/data`, { data: { hacked: true } });
    check('another account can\'t write your data', r.status === 403);
    r = await b('GET', `list/${U}/images`);
    check('another account can\'t list your photos', r.status === 403);
    r = await client()('GET', `doc/${U}`);
    check('signed out: no data', r.status === 401 && r.code === 'unauthenticated');
    r = await a('GET', `doc/users/${uidA}/..%2F${uidB}`);
    check('path tricks refused', r.status === 400 || r.status === 403, r);
    r = await a('GET', 'doc/admins/x');
    check('only users/... paths', r.status === 400);
    const forged = client(); forged.setCookie('wo_session=' + 'A'.repeat(43));
    check('a made-up session cookie is refused', (await forged('GET', `doc/${U}`)).status === 401);

    // ---- cross-site protection ----
    r = await a('PUT', `doc/${U}`, { data: { age: 1 } }, { 'X-Workout-Client': null });
    check('writes without the app\'s header are refused', r.status === 403);
    r = await a('PUT', `doc/${U}`, 'data=1', { 'Content-Type': 'application/x-www-form-urlencoded' });
    check('form posts are refused', r.status === 415);
    r = await a('GET', `doc/${U}`);
    check('...and nothing changed', r.json.data.age === 30);
    const cors = await get('/api/auth/me', { headers: { Origin: 'https://evil.example' } });
    check('no CORS: other sites can\'t read answers', !cors.headers.get('access-control-allow-origin'));

    // ---- size limits ----
    r = await a('PUT', `doc/${U}/progress/data`, { data: { big: 'x'.repeat(1_100_000) } });
    check('a document over 1 MB is refused', r.status === 413 && r.code === 'resource-exhausted');
    r = await a('PUT', `doc/${U}/progress/data`, { data: { big: 'x'.repeat(2_100_000) } });
    check('a request over 2 MB is refused', r.status === 413);
    r = await a('GET', `doc/${U}/progress/data`);
    check('...and the saved document is intact', r.json.data.weightByDate && !r.json.data.big);

    // ---- copy an account from Firebase ----
    const c = client();
    r = await c('POST', 'auth/import', { email: 'carol@example.com', password: 'secret123', docs: {
      '': { age: 41, heightFt: 5, heightIn: 6, weight: 150 },
      'progress/data': { weightByDate: { '2026-11-01': 150 }, workoutTypes: { Squat: { name: 'Squat', imageUrl: 'img:img_q1' } } },
      'images/img_q1': { dataUrl: 'data:image/jpeg;base64,QQQ', createdAt: '2026-10-01T00:00:00.000Z' },
    } });
    check('copy an account: created and signed in', r.status === 200 && (await c('GET', 'auth/me')).json.user.email === 'carol@example.com', r);
    const uidC = r.json.user.uid;
    r = await c('GET', `doc/users/${uidC}/progress/data`);
    check('copied progress is there', r.json.data.workoutTypes.Squat.imageUrl === 'img:img_q1');
    r = await c('GET', `list/users/${uidC}/images`);
    check('copied photos are there', r.json.docs.length === 1 && r.json.docs[0].id === 'img_q1');
    r = await c('POST', 'auth/login', { email: 'carol@example.com', password: 'secret123' });
    check('the copied account signs in with the same password', r.status === 200);
    r = await client()('POST', 'auth/import', { email: 'alex@example.com', password: 'secret123', docs: { '': { age: 1 } } });
    check('can\'t copy over an existing account', r.status === 409);
    r = await a('GET', `doc/${U}`);
    check('...and it is untouched', r.json.data.age === 30);
    r = await client()('POST', 'auth/import', { email: 'dan@example.com', password: 'secret123', docs: { '../x': {} } });
    check('copied paths are checked', r.status === 400);
    check('...and no half-made account is left', (await client()('POST', 'auth/login', { email: 'dan@example.com', password: 'secret123' })).code === 'auth/user-not-found');

    // ---- delete account ----
    r = await b('DELETE', 'auth/account');
    check('delete account', r.status === 200 && (await b('GET', 'auth/me')).json.user === null);
    r = await client()('POST', 'auth/login', { email: 'bea@example.com', password: 'secret123' });
    check('...it is gone', r.code === 'auth/user-not-found');

    // ---- account cap (MAX_ACCOUNTS=6 here) ----
    let capped = null;
    for (let i = 0; i < 6 && !capped; i++) {
      const res = await client()('POST', 'auth/signup', { email: `fill${i}@example.com`, password: 'secret123' });
      if (res.status !== 200) capped = res;
    }
    check('new accounts stop at the cap', capped && capped.status === 403 && capped.code === 'auth/operation-not-allowed', capped);

    // ---- rate limits ----
    const guesser = client();
    let limited = 0;
    for (let i = 0; i < 25; i++) if ((await guesser('POST', 'auth/login', { email: 'alex@example.com', password: 'guess' + i })).status === 429) limited++;
    check('password guessing gets slowed down', limited >= 4, { limited });
    const other = client();
    r = await other('POST', 'auth/login', { email: 'alex@example.com', password: 'secret123' });
    check('after 20 wrong passwords the account is locked for the hour, even with the right password from elsewhere', r.status === 429 && r.code === 'auth/too-many-requests', r);
    r = await other('POST', 'auth/login', { email: 'carol@example.com', password: 'secret123' });
    check('...other accounts are not affected', r.status === 200);
    const spoof = client('100.99.0.1');
    let spoofLimited = false;
    for (let i = 0; i < 35; i++) {
      const res = await fetch(ORIGIN + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Workout-Client': '1', 'X-Forwarded-For': `1.2.3.${i}, 100.99.0.1` }, body: JSON.stringify({ email: 'nobody@example.com', password: 'x' }) });
      if (res.status === 429) spoofLimited = true;
    }
    check('a faked X-Forwarded-For doesn\'t dodge the limit', spoofLimited);

    // ---- backup ----
    const backups = fs.readdirSync(path.join(DATA, 'backups'));
    check('a dated backup of the database is made', backups.length === 1 && /^workout-\d{4}-\d{2}-\d{2}\.db$/.test(backups[0]), backups);
  } catch (e) {
    fails.push('crash'); console.log('FAIL  crashed: ' + (e && e.stack || e));
  } finally {
    server.close();
    fs.rmSync(DATA, { recursive: true, force: true });
  }
  console.log(fails.length ? `${fails.length} failed` : 'all passed');
  process.exit(fails.length ? 1 : 0);
})();
