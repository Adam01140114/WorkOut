// Firebase data copied to the Mac ahead of time (server/firebase-to-mac.js) becomes the account's data at its first
// sign-up with that email. Uses a throwaway data folder; Firebase isn't contacted. Run: node test/pending-import-test.js
const fs = require('fs');
const os = require('os');
const path = require('path');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'workout-pending-test-'));
process.env.DATA_DIR = DATA;
const { pendingFile } = require('../server/firebase-to-mac.js');
const { start } = require('../server/server.js');

const fails = [];
const check = (name, ok, detail) => { if (!ok) fails.push(name); console.log(`${ok ? 'pass' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : '\n      ' + JSON.stringify(detail)}`); };
const stage = (email, docs, extra = {}) => {
  fs.mkdirSync(path.join(DATA, 'pending-imports'), { recursive: true });
  fs.writeFileSync(pendingFile(email), JSON.stringify({ email, from: 'firebase:test', createdAt: new Date().toISOString(), docs, ...extra }));
};

(async () => {
  const server = await start(0, '127.0.0.1');
  const ORIGIN = `http://127.0.0.1:${server.address().port}/api/`;
  let n = 0;
  const client = () => {
    let cookie = ''; const ip = `100.64.2.${++n}`;
    return async (method, route, body) => {
      const headers = { 'X-Forwarded-For': ip, 'X-Workout-Client': '1', 'Content-Type': 'application/json' };
      if (cookie) headers.Cookie = cookie;
      const r = await fetch(ORIGIN + route, { method, headers, body: body ? JSON.stringify(body) : undefined });
      const set = r.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
      return { status: r.status, json: await r.json().catch(() => null) };
    };
  };
  try {
    const docs = {
      '': { age: 31, heightFt: 5, heightIn: 9, weight: 172, bmr: 1790, createdAt: '2025-08-19T19:20:00.000Z' },
      'progress/data': { foodDataByDate: { '2026-11-29': { tacos: { name: 'Tacos', calories: 300, quantity: 2, totalCalories: 600 } } }, weightByDate: { '2026-11-29': 172 } },
      'images/img_1': { dataUrl: 'data:image/jpeg;base64,AAAA' },
      '../escape': { bad: true },
    };
    stage('me@example.com', docs);
    const a = client();
    let r = await a('POST', 'auth/signup', { email: 'Me@Example.com', password: 'newpass1' });
    check('sign up with the staged email', r.status === 200, r);
    const uid = r.json.user.uid;
    r = await a('GET', `doc/users/${uid}`);
    check('the account starts with its old profile', r.json.exists && r.json.data.age === 31 && r.json.data.bmr === 1790, r.json);
    r = await a('GET', `doc/users/${uid}/progress/data`);
    check('and its progress (food, weight)', r.json.exists && r.json.data.foodDataByDate['2026-11-29'].tacos.totalCalories === 600 && r.json.data.weightByDate['2026-11-29'] === 172, r.json);
    r = await a('GET', `list/users/${uid}/images`);
    check('and its photos', r.json.docs.length === 1 && r.json.docs[0].id === 'img_1', r.json);
    check('bad paths in the file are skipped', !fs.existsSync(path.join(DATA, 'escape')));
    check('the staged file is removed once used', !fs.existsSync(pendingFile('me@example.com')));

    r = await client()('POST', 'auth/signup', { email: 'someone@example.com', password: 'newpass1' });
    r = await (async () => { const c = client(); const s = await c('POST', 'auth/signup', { email: 'third@example.com', password: 'newpass1' }); return c('GET', `doc/users/${s.json.user.uid}`); })();
    check('other new accounts start empty', r.json.exists === false, r.json);

    stage('old@example.com', docs, { createdAt: new Date(Date.now() - 15 * 864e5).toISOString() });
    let c = client(); let s = await c('POST', 'auth/signup', { email: 'old@example.com', password: 'newpass1' });
    check('a file older than 14 days is ignored', (await c('GET', `doc/users/${s.json.user.uid}`)).json.exists === false);

    stage('mismatch@example.com', docs, { email: 'other@example.com' });
    c = client(); s = await c('POST', 'auth/signup', { email: 'mismatch@example.com', password: 'newpass1' });
    check('a file for a different email is ignored', (await c('GET', `doc/users/${s.json.user.uid}`)).json.exists === false);
  } catch (e) { console.error(e); fails.push('crashed'); }
  finally {
    server.close();
    fs.rmSync(DATA, { recursive: true, force: true });
    console.log(fails.length ? `\n${fails.length} FAILED: ${fails.join('; ')}` : '\nAll pending-import checks passed.');
    process.exit(fails.length ? 1 : 0);
  }
})();
