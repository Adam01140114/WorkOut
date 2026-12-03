// Meal photos on the Mac's server (server/meals.js, meal-queue.js, the drive check in server.js): one or several
// photos per meal, ingredients (name, amount, calories) whose sum is always the total, older one-photo meals.
// Claude is faked (MEAL_AI_FAKE=1): nothing goes to the API. Uses a throwaway data folder.
// Run: node test/meals-test.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawn } = require('child_process');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'workout-meals-test-'));
process.env.DATA_DIR = DATA;
process.env.MEAL_AI_FAKE = '1';
process.env.MEAL_AI_FAKE_DELAY_MS = '50';
const { start } = require('../server/server.js');
const QUEUE = path.join(__dirname, '..', 'server', 'meal-queue.js');
const SERVER = path.join(__dirname, '..', 'server', 'server.js');

const fails = [];
const check = (name, ok, detail) => { if (!ok) fails.push(name); console.log(`${ok ? 'pass' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : '\n      ' + JSON.stringify(detail).slice(0, 400)}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jpeg = (n, fill = 7) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(n, fill)]);
const queue = (...args) => {
  try { return { code: 0, out: execFileSync('node', [QUEUE, ...args], { env: { ...process.env, DATA_DIR: DATA }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) }; }
  catch (e) { return { code: e.status, out: String(e.stdout || '') + String(e.stderr || '') }; }
};

(async () => {
  const server = await start(0, '127.0.0.1');
  const ORIGIN = `http://127.0.0.1:${server.address().port}`;
  let ipN = 0;
  const client = () => {
    const ip = `100.64.1.${++ipN}`;
    let cookie = '';
    const c = async (method, route, body, extra = {}) => {
      const headers = { 'X-Forwarded-For': ip, 'X-Forwarded-Proto': 'https', 'X-Workout-Client': '1', 'X-Base-Path': '/workout/', ...extra };
      if (cookie) headers.Cookie = cookie;
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      for (const k of Object.keys(headers)) if (headers[k] === null) delete headers[k];
      const res = await fetch(ORIGIN + '/api/' + route, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      const set = res.headers.get('set-cookie');
      if (set) { const v = set.split(';')[0]; cookie = /=$/.test(v) ? '' : v; }
      const type = res.headers.get('content-type') || '';
      if (type.startsWith('image/')) return { status: res.status, type, bytes: Buffer.from(await res.arrayBuffer()), headers: res.headers };
      let json = null; try { json = await res.json(); } catch {}
      return { status: res.status, json, code: json && json.error && json.error.code };
    };
    return c;
  };
  const waitFor = async (c, id, status, ms = 4000) => {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      const m = (await c('GET', 'meals')).json.meals.find((x) => x.id === id);
      if (m && m.status === status) return m;
      await sleep(60);
    }
    return (await c('GET', 'meals')).json.meals.find((x) => x.id === id);
  };

  try {
    const owner = client(), other = client();
    let r = await owner('POST', 'auth/signup', { email: 'owner@example.com', password: 'secret123' });
    const uid = r.json.user.uid;
    await other('POST', 'auth/signup', { email: 'other@example.com', password: 'secret123' });

    r = await owner('GET', 'meals');
    check('the first account on the Mac has meal photos', r.status === 200 && r.json.enabled === true && r.json.meals.length === 0, r);
    r = await other('GET', 'meals');
    check('other accounts don\'t', r.json.enabled === false);
    r = await other('POST', 'meals', { date: '2026-12-01', photo: jpeg(500).toString('base64') });
    check('and can\'t add photos', r.status === 403, r);
    r = await client()('GET', 'meals');
    check('signed out: refused', r.status === 401);

    // ---- add a photo; the (fake) API reads it right away
    const photo = jpeg(200_000), thumb = jpeg(20_000, 9);
    r = await owner('POST', 'meals', { date: '2026-12-01', eatenAt: '2026-12-01T19:30:00.000Z', note: 'large bowl', photo: photo.toString('base64'), thumb: thumb.toString('base64') });
    check('add a meal photo', r.status === 200 && r.json.meal.status === 'waiting' && r.json.meal.date === '2026-12-01' && r.json.meal.note === 'large bowl', r);
    const id = r.json.meal.id;
    check('the photo and thumbnail are kept in DATA_DIR/meals/<uid>/', fs.readFileSync(path.join(DATA, 'meals', uid, `${id}.jpg`)).equals(photo) && fs.readFileSync(path.join(DATA, 'meals', uid, `${id}-thumb.jpg`)).equals(thumb));
    let m = await waitFor(owner, id, 'done');
    check('Claude\'s answer is saved: calories, title, items', m && m.status === 'done' && m.calories === 640 && m.title === 'Test plate' && m.items.length === 3 && m.confidence === 'medium', m);
    check('an app page from before several photos (one photo + thumb) still works: photos = 1', m.photos === 1 && /\(1 photo[,)]/.test(m.comment), m);
    check('each ingredient has a name, an amount and calories, and they add up to the total',
      m.items.every((it) => it.name && it.amount && Number.isInteger(it.calories)) && m.items.reduce((t, it) => t + it.calories, 0) === m.calories, m.items);

    r = await owner('GET', `meals/${id}/photo`);
    check('the photo is served to its owner', r.status === 200 && r.type === 'image/jpeg' && r.bytes.equals(photo) && /private/.test(r.headers.get('cache-control')), r.status);
    r = await owner('GET', `meals/${id}/photo?size=thumb`);
    check('and the thumbnail', r.status === 200 && r.bytes.equals(thumb));
    r = await other('GET', `meals/${id}/photo`);
    check('not to another account', r.status === 404);
    r = await client()('GET', `meals/${id}/photo`);
    check('not when signed out', r.status === 401);
    r = await owner('GET', `meals/../../server/server.js/photo`);
    check('no path tricks', r.status === 404);
    r = await owner('GET', `meals/${id}/photo?n=2`);
    check('a one-photo meal has no photo 2', r.status === 404);

    // ---- several photos of one meal (other angles, the label, the menu), sent together
    const pics = [jpeg(150_000, 1), jpeg(120_000, 2), jpeg(90_000, 3)];
    const pthumbs = [jpeg(9000, 4), jpeg(8000, 5), jpeg(7000, 6)];
    r = await owner('POST', 'meals', { date: '2026-12-01', note: 'shared plate', photos: pics.map((p, i) => ({ photo: p.toString('base64'), thumb: pthumbs[i].toString('base64') })) });
    check('add a meal with 3 photos', r.status === 200 && r.json.meal.photos === 3 && r.json.meal.status === 'waiting', r);
    const idm = r.json.meal.id;
    const names = ['', '-2', '-3'];
    check('all 3 photos and thumbnails are kept, in order ({id}.jpg, {id}-2.jpg, {id}-3.jpg)', names.every((n, i) =>
      fs.readFileSync(path.join(DATA, 'meals', uid, `${idm}${n}.jpg`)).equals(pics[i]) && fs.readFileSync(path.join(DATA, 'meals', uid, `${idm}${n}-thumb.jpg`)).equals(pthumbs[i])));
    m = await waitFor(owner, idm, 'done');
    check('Claude read all 3 photos in one request', m && m.status === 'done' && /\(3 photos[,)]/.test(m.comment), m);
    let served = [];
    for (const n of [1, 2, 3]) served.push(await owner('GET', `meals/${idm}/photo${n > 1 ? '?n=' + n : ''}`));
    check('each photo is served (?n=2, ?n=3)', served.every((x, i) => x.status === 200 && x.bytes.equals(pics[i])), served.map((x) => x.status));
    r = await owner('GET', `meals/${idm}/photo?n=3&size=thumb`);
    check('and each thumbnail', r.status === 200 && r.bytes.equals(pthumbs[2]));
    const badN = [];
    for (const q of ['n=4', 'n=0', 'n=-1', 'n=1.5', 'n=abc', 'n=']) badN.push((await owner('GET', `meals/${idm}/photo?${q}`)).status);
    check('no photo past the last one, and no odd numbers', badN.every((x) => x === 404), badN);
    r = await other('GET', `meals/${idm}/photo?n=2`);
    check('photo 2 isn\'t served to another account', r.status === 404);
    r = await owner('POST', 'meals', { date: '2026-12-01', photos: Array.from({ length: 7 }, () => ({ photo: jpeg(500).toString('base64') })) });
    check('at most 6 photos per meal', r.status === 400 && /up to 6/.test(r.json.error.message), r);
    r = await owner('POST', 'meals', { date: '2026-12-01', photos: [] });
    check('a meal needs a photo', r.status === 400, r);
    const before = fs.readdirSync(path.join(DATA, 'meals', uid)).length;
    r = await owner('POST', 'meals', { date: '2026-12-01', photos: [{ photo: jpeg(500).toString('base64') }, { photo: Buffer.from('<svg/>'.repeat(50)).toString('base64') }] });
    check('one bad photo refuses the whole meal, and nothing is left behind', r.status === 400 && /number 2/.test(r.json.error.message) &&
      fs.readdirSync(path.join(DATA, 'meals', uid)).length === before, r);
    r = await owner('POST', 'meals', { date: '2026-12-01', photos: Array.from({ length: 4 }, () => ({ photo: jpeg(7_000_000).toString('base64') })) });
    check('photos too big together are refused (24 MB a meal)', r.status === 413 && fs.readdirSync(path.join(DATA, 'meals', uid)).length === before, r.status);

    // ---- edit the ingredients: the total is always their sum
    r = await owner('PATCH', `meals/${idm}`, { title: 'Shared rice plate', items: [
      { name: 'Jasmine rice', amount: '1.5 cups', calories: 310 }, { name: 'Grilled chicken thigh', amount: '5 oz', calories: 290.4 }, { name: '  Sriracha mayo ', amount: '1 tbsp', calories: 90 }] });
    m = r.json.meal;
    check('change ingredients: the total becomes their sum', r.status === 200 && m.calories === 690 && m.caloriesEdited === true && m.title === 'Shared rice plate' &&
      m.items.length === 3 && m.items[1].calories === 290 && m.items[2].name === 'Sriracha mayo' && m.items[0].amount === '1.5 cups', r);
    r = await owner('PATCH', `meals/${idm}`, { calories: 900 });
    check('a typed total on a meal with ingredients is refused (it would no longer match)', r.status === 400 && /sum/.test(r.json.error.message) &&
      (await owner('GET', 'meals')).json.meals.find((x) => x.id === idm).calories === 690, r);
    r = await owner('PATCH', `meals/${idm}`, { items: [{ name: 'Rice', amount: '1 cup', calories: 200 }], calories: 999 });
    check('ingredients and a total together: the ingredients win', r.status === 200 && r.json.meal.calories === 200, r);
    r = await owner('PATCH', `meals/${idm}`, { items: [{ name: '', amount: '1 cup', calories: 200 }] });
    check('every ingredient needs a name', r.status === 400 && /name/.test(r.json.error.message), r);
    r = await owner('PATCH', `meals/${idm}`, { items: [{ name: 'Rice', calories: -1 }] });
    check('ingredient calories can\'t be negative', r.status === 400, r);
    r = await owner('PATCH', `meals/${idm}`, { items: [{ name: 'Rice', calories: 'lots' }] });
    check('or words', r.status === 400, r);
    r = await owner('PATCH', `meals/${idm}`, { items: Array.from({ length: 41 }, (_, i) => ({ name: 'x' + i, calories: 1 })) });
    check('at most 40 ingredients', r.status === 400, r);
    r = await owner('PATCH', `meals/${idm}`, { items: 'rice' });
    check('ingredients must be a list', r.status === 400, r);
    r = await owner('PATCH', `meals/${idm}`, { items: [], calories: 450 });
    check('clear the ingredients and type a total instead', r.status === 200 && r.json.meal.items.length === 0 && r.json.meal.calories === 450, r);
    r = await other('PATCH', `meals/${idm}`, { items: [{ name: 'x', calories: 1 }] });
    check('another account can\'t change the ingredients', r.status === 404);

    // ---- bad uploads
    r = await owner('POST', 'meals', { date: '2026-12-01', photo: Buffer.from('<svg/>'.repeat(50)).toString('base64') });
    check('only JPEG photos', r.status === 400, r);
    r = await owner('POST', 'meals', { date: '12/01/2026', photo: jpeg(500).toString('base64') });
    check('a bad date is refused', r.status === 400, r);
    r = await owner('POST', 'meals', { date: '2026-12-01', photo: jpeg(9_000_000).toString('base64') });
    check('a photo over 8 MB is refused', r.status === 413, r.status);
    r = await owner('POST', 'meals', { date: '2026-12-01', photo: jpeg(500).toString('base64') }, { 'X-Workout-Client': null });
    check('writes need the app\'s header', r.status === 403);

    // ---- fix the calories (by its ingredients), rename, move to another day
    const first = (await owner('GET', 'meals')).json.meals.find((x) => x.id === id);
    r = await owner('PATCH', `meals/${id}`, { items: first.items.map((it, i) => ({ ...it, calories: i === 0 ? it.calories + 72.4 : it.calories })) });
    check('fix the calories of one ingredient: the total follows', r.status === 200 && r.json.meal.calories === 712 && r.json.meal.caloriesEdited === true, r);
    r = await owner('PATCH', `meals/${id}`, { title: 'Poke bowl', date: '2026-11-30' });
    check('rename and move to another day', r.json.meal.title === 'Poke bowl' && r.json.meal.date === '2026-11-30', r);
    r = await owner('PATCH', `meals/${id}`, { calories: -5 });
    check('negative calories refused', r.status === 400);
    r = await other('PATCH', `meals/${id}`, { calories: 1 });
    check('another account can\'t change it', r.status === 404);

    // ---- analyze again
    r = await owner('POST', `meals/${id}/analyze`, {});
    check('analyze again puts it back in line', r.status === 200 && r.json.meal.status === 'waiting', r);
    m = await waitFor(owner, id, 'done');
    check('and the new answer replaces the typed calories', m.calories === 640 && m.caloriesEdited === false, m);

    // ---- the scheduled task's path: the API can't read it (fake "busy"), so it waits for meal-queue.js
    r = await owner('POST', 'meals', { date: '2026-12-01', note: 'busy', photo: jpeg(1000).toString('base64') });
    const id2 = r.json.meal.id;
    await sleep(400);
    m = (await owner('GET', 'meals')).json.meals.find((x) => x.id === id2);
    check('when the API can\'t read it, the photo stays waiting', m.status === 'waiting', m);
    let q = queue('waiting');
    let listed = JSON.parse(q.out);
    check('meal-queue.js waiting lists it with its photo path and the instructions', q.code === 0 && listed.meals.length === 1 && listed.meals[0].id === id2 &&
      listed.meals[0].photo === path.join(DATA, 'meals', uid, `${id2}.jpg`) && /calories/.test(listed.howToEstimate) && /save <id>/.test(listed.howToAnswer), q.out);
    check('... with every photo of the meal and the ingredient format', JSON.stringify(listed.meals[0].photos) === JSON.stringify([path.join(DATA, 'meals', uid, `${id2}.jpg`)]) &&
      /ingredients/.test(listed.howToAnswer) && /every photo/.test(listed.howToAnswer) && /ingredient/i.test(listed.howToEstimate), listed);
    // Claude's total (431) is wrong on purpose: the ingredients add up to 430, so 430 is saved.
    q = queue('save', id2, '{"is_food":true,"title":"Two tacos","ingredients":[{"name":"Carnitas tacos on corn tortillas","amount":"2 tacos","calories":340},{"name":"Salsa verde","amount":"2 tbsp","calories":10},{"name":"Mexican rice","amount":"1/2 cup","calories":80}],"calories":431,"confidence":"high","comment":"Corn tortillas."}');
    check('meal-queue.js save stores the answer, with the total as the sum of the ingredients', q.code === 0 && /Two tacos, 430 calories \(3 ingredients\)/.test(q.out), q.out);
    m = (await owner('GET', 'meals')).json.meals.find((x) => x.id === id2);
    check('the app sees it', m.status === 'done' && m.calories === 430 && m.title === 'Two tacos' && m.confidence === 'high' &&
      m.items.length === 3 && m.items[0].amount === '2 tacos', m);
    r = await owner('POST', 'meals', { date: '2026-12-01', note: 'busy', photos: [{ photo: jpeg(1000, 1).toString('base64') }, { photo: jpeg(1000, 2).toString('base64') }] });
    const id4 = r.json.meal.id;
    await sleep(300);
    listed = JSON.parse(queue('waiting').out);
    check('a waiting meal with 2 photos is listed with both', listed.meals.length === 1 && JSON.stringify(listed.meals[0].photos) ===
      JSON.stringify([path.join(DATA, 'meals', uid, `${id4}.jpg`), path.join(DATA, 'meals', uid, `${id4}-2.jpg`)]), listed.meals);
    q = queue('save', id4, '{"is_food":true,"title":"Granola bar","items":[{"name":"Chewy granola bar","portion":"1 bar (24 g)","calories":100}],"confidence":"high","comment":"From the label."}');
    m = (await owner('GET', 'meals')).json.meals.find((x) => x.id === id4);
    check('an answer in the older format (items, portion, no total) still saves: one line, total = it', q.code === 0 && m.calories === 100 &&
      m.items.length === 1 && m.items[0].amount === '1 bar (24 g)', m);
    q = queue('save', id2, '{"calories":1}');
    check('a meal that already has calories isn\'t overwritten', q.code === 1 && /isn't waiting/.test(q.out), q.out);
    q = queue('waiting');
    check('nothing waiting: an empty list', JSON.parse(q.out).meals.length === 0 && !JSON.parse(q.out).howToEstimate, q.out);
    r = await owner('POST', 'meals', { date: '2026-12-01', note: 'busy', photo: jpeg(1000).toString('base64') });
    const id3 = r.json.meal.id;
    await sleep(300);
    q = queue('save', id3, 'not json');
    check('a broken answer is refused', q.code === 1 && /not valid JSON/.test(q.out));
    q = queue('fail', id3, 'The photo is too dark to see the food.');
    m = (await owner('GET', 'meals')).json.meals.find((x) => x.id === id3);
    check('meal-queue.js fail shows the reason', q.code === 0 && m.status === 'failed' && m.error === 'The photo is too dark to see the food.', m);
    r = await owner('PATCH', `meals/${id3}`, { calories: 300 });
    check('typing calories on a failed photo makes it count', r.json.meal.status === 'done' && r.json.meal.calories === 300 && r.json.meal.title === 'Meal', r);
    // another account's photo (made by hand) is never listed for the task
    fs.mkdirSync(path.join(DATA, 'meals', 'x'), { recursive: true });
    const { DatabaseSync } = require('node:sqlite');
    const raw = new DatabaseSync(path.join(DATA, 'workout.db'));
    const otherUid = raw.prepare("SELECT uid FROM users WHERE email = 'other@example.com'").get().uid;
    fs.mkdirSync(path.join(DATA, 'meals', otherUid), { recursive: true });
    fs.writeFileSync(path.join(DATA, 'meals', otherUid, 'aaaaaaaaaaaaaaaaaaaaaaaa.jpg'), jpeg(100));
    raw.prepare("INSERT INTO meals (id, uid, date, eaten_at, created_at, status) VALUES ('aaaaaaaaaaaaaaaaaaaaaaaa', ?, '2026-12-01', 'x', 'x', 'waiting')").run(otherUid);
    check('the task only sees the owner\'s photos', JSON.parse(queue('waiting').out).meals.length === 0);

    // ---- a meal saved before several photos and ingredients: one photo, "portion", a total that was typed
    raw.prepare(`INSERT INTO meals (id, uid, date, eaten_at, created_at, note, status, is_food, title, calories, items, confidence, comment, calories_edited)
      VALUES ('bbbbbbbbbbbbbbbbbbbbbbbb', ?, '2026-11-30', '2026-11-30T20:00:00.000Z', '2026-11-30T20:00:00.000Z', '', 'done', 1, 'Bean burrito', 723,
      '[{"name":"Burrito","portion":"1 large","calories":723}]', 'high', 'Old answer.', 0)`).run(uid);
    raw.prepare(`INSERT INTO meals (id, uid, date, eaten_at, created_at, note, status, is_food, title, calories, items, calories_edited)
      VALUES ('cccccccccccccccccccccccc', ?, '2026-11-30', '2026-11-30T21:00:00.000Z', '2026-11-30T21:00:00.000Z', '', 'done', 1, 'Meal', 300, '[]', 1)`).run(uid);
    fs.writeFileSync(path.join(DATA, 'meals', uid, 'bbbbbbbbbbbbbbbbbbbbbbbb.jpg'), jpeg(300, 8));
    const all = (await owner('GET', 'meals')).json.meals;
    const oldOne = all.find((x) => x.id === 'bbbbbbbbbbbbbbbbbbbbbbbb'), typed = all.find((x) => x.id === 'cccccccccccccccccccccccc');
    check('an older meal loads: one photo, its item with the amount from "portion"', oldOne && oldOne.photos === 1 && oldOne.calories === 723 &&
      oldOne.items.length === 1 && oldOne.items[0].amount === '1 large' && oldOne.items[0].name === 'Burrito', oldOne);
    check('an older meal with only a typed total loads with no ingredients', typed && typed.photos === 1 && typed.calories === 300 && typed.items.length === 0, typed);
    r = await owner('GET', 'meals/bbbbbbbbbbbbbbbbbbbbbbbb/photo');
    check('and its photo is served', r.status === 200 && r.bytes.equals(jpeg(300, 8)));

    // ---- a database from before the photos column gets it, and its meals count as one photo each
    {
      const { initMealsTable, view } = require('../server/meals.js');
      const old = new DatabaseSync(':memory:');
      old.exec(`CREATE TABLE users (uid TEXT PRIMARY KEY);
        CREATE TABLE meals (id TEXT PRIMARY KEY, uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE, date TEXT NOT NULL, eaten_at TEXT NOT NULL,
          created_at TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', status TEXT NOT NULL, is_food INTEGER, title TEXT, calories INTEGER, items TEXT,
          confidence TEXT, comment TEXT, calories_edited INTEGER NOT NULL DEFAULT 0, error TEXT, analyzed_at TEXT, analyzed_by TEXT,
          photo_bytes INTEGER NOT NULL DEFAULT 0);
        INSERT INTO users VALUES ('u1');
        INSERT INTO meals (id, uid, date, eaten_at, created_at, status, calories, items) VALUES ('m1', 'u1', '2026-11-30', 'x', 'x', 'done', 723, '[{"name":"Burrito","portion":"1 large","calories":723}]');`);
      initMealsTable(old);
      initMealsTable(old); // twice is fine
      const row = old.prepare("SELECT * FROM meals WHERE id = 'm1'").get();
      const v = view(row);
      check('an older database gets the photos column; its meals have 1 photo', row.photos === 1 && v.photos === 1 && v.items[0].amount === '1 large' && v.calories === 723, v);
      old.close();
    }

    // ---- delete
    r = await owner('DELETE', `meals/${id}`);
    check('delete a meal', r.status === 200 && !(await owner('GET', 'meals')).json.meals.some((x) => x.id === id));
    check('its photo files are gone', !fs.existsSync(path.join(DATA, 'meals', uid, `${id}.jpg`)) && !fs.existsSync(path.join(DATA, 'meals', uid, `${id}-thumb.jpg`)));
    r = await owner('DELETE', `meals/${idm}`);
    check('deleting a 3-photo meal removes all 6 files', r.status === 200 && !fs.readdirSync(path.join(DATA, 'meals', uid)).some((f) => f.startsWith(idm)));
    r = await owner('DELETE', 'auth/account');
    check('deleting the account removes its photo folder', r.status === 200 && !fs.existsSync(path.join(DATA, 'meals', uid)));
    check('and its meals', raw.prepare('SELECT COUNT(*) AS n FROM meals WHERE uid = ?').get(uid).n === 0);
    raw.close();

    // ---- the drive check
    const fake = '/Volumes/NoSuchDrive-' + process.pid;
    const child = spawn('node', [SERVER], { env: { ...process.env, DATA_DIR: fake + '/WorkOut/data', PORT: '0', MEAL_AI_FAKE: '' } });
    let errText = '';
    child.stderr.on('data', (d) => { errText += d; });
    await sleep(1500);
    child.kill();
    check('with the drive unplugged the server waits instead of starting', /isn't connected/.test(errText) && !fs.existsSync(fake), errText);
    q = (() => { try { execFileSync('node', [QUEUE, 'waiting'], { env: { ...process.env, DATA_DIR: fake + '/x' }, stdio: 'pipe' }); return 0; } catch (e) { return e.status; } })();
    check('meal-queue.js stops too, without creating anything', q === 1 && !fs.existsSync(fake));
  } catch (e) {
    console.error(e);
    fails.push('crashed');
  } finally {
    server.close();
    fs.rmSync(DATA, { recursive: true, force: true });
    console.log(fails.length ? `\n${fails.length} FAILED: ${fails.join('; ')}` : '\nAll meal checks passed.');
    process.exit(fails.length ? 1 : 0);
  }
})();
