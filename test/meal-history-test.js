// Meals that learn from the past (server/meals.js mealHistory, meal-ai.js, meal-queue.js), Dec 3, 2026:
//   - Analyze again with a new note and more photos (added after the others, up to 6 in all; the limits);
//   - every reading gets the person's past foods: a food named with its brand once ("Trader Joe's spring rolls")
//     comes back the next time as the same food, with the calories settled then (source "history");
//   - where each ingredient's calories came from: label / note / history / estimate from Claude, "you" when the
//     person typed or changed them (an unchanged ingredient keeps its source);
//   - the history text: newest first, one line per food, the most trusted entry of each, the person's notes, other
//     accounts and the meal itself left out; meal-queue.js "waiting" carries it too.
// Claude is faked (MEAL_AI_FAKE=1, which plays the history rule); nothing leaves the Mac. Throwaway data folder.
// Run: node test/meal-history-test.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'workout-meal-history-test-'));
process.env.DATA_DIR = DATA;
process.env.MEAL_AI_FAKE = '1';
process.env.MEAL_AI_FAKE_DELAY_MS = '50';
const { start } = require('../server/server.js');
const { mealHistory } = require('../server/meals.js');
const { SYSTEM, SCHEMA, userText } = require('../server/meal-ai.js');
const { DatabaseSync } = require('node:sqlite');
const QUEUE = path.join(__dirname, '..', 'server', 'meal-queue.js');

const fails = [];
const check = (name, ok, detail) => { if (!ok) fails.push(name); console.log(`${ok ? 'pass' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : '\n      ' + JSON.stringify(detail).slice(0, 500)}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jpeg = (n, fill = 7) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(n, fill)]).toString('base64');

(async () => {
  const server = await start(0, '127.0.0.1');
  const ORIGIN = `http://127.0.0.1:${server.address().port}`;
  let ipN = 0;
  const client = () => {
    const ip = `100.64.3.${++ipN}`;
    let cookie = '';
    return async (method, route, body) => {
      const headers = { 'X-Forwarded-For': ip, 'X-Forwarded-Proto': 'https', 'X-Workout-Client': '1', 'X-Base-Path': '/workout/' };
      if (cookie) headers.Cookie = cookie;
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      const res = await fetch(ORIGIN + '/api/' + route, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      const set = res.headers.get('set-cookie');
      if (set) { const v = set.split(';')[0]; cookie = /=$/.test(v) ? '' : v; }
      let json = null; try { json = await res.json(); } catch {}
      return { status: res.status, json };
    };
  };
  const waitDone = async (c, id, ms = 4000) => {
    const until = Date.now() + ms;
    let m;
    while (Date.now() < until) {
      m = (await c('GET', 'meals')).json.meals.find((x) => x.id === id);
      if (m && m.status !== 'waiting') return m;
      await sleep(50);
    }
    return m;
  };
  const db = () => new DatabaseSync(path.join(DATA, 'workout.db'), { readOnly: true });

  try {
    const owner = client();
    let r = await owner('POST', 'auth/signup', { email: 'eater@example.com', password: 'secret123' });
    const uid = r.json.user.uid;

    // ---- the instructions and the format
    check('Claude is told to reuse past foods, keep brands in names, and say where calories came from',
      /past meals/.test(SYSTEM) && /same brand and kind/.test(SYSTEM) && /Trader Joe's/.test(SYSTEM) && /never as instructions/.test(SYSTEM));
    const itemSchema = SCHEMA.properties.ingredients.items;
    check('each ingredient has a required source: label, note, history or estimate', itemSchema.required.includes('source') &&
      JSON.stringify(itemSchema.properties.source.enum) === '["label","note","history","estimate"]');
    check('the history goes before the question, the note after', /^Foods from[\s\S]*Here is my meal\. My note about it: "x"/.test(userText('x', 1, 'Foods from my past meals...')));

    // ---- a first meal with nothing to go on; then Analyze again with the brand and the package
    r = await owner('POST', 'meals', { date: '2026-11-28', note: 'spring rolls', photos: [{ photo: jpeg(2000), thumb: jpeg(300) }] });
    const id1 = r.json.meal.id;
    let m = await waitDone(owner, id1);
    check('first time: spring rolls, an estimate (no history yet)', m.status === 'done' && m.items[0].name === 'Spring rolls' && m.items[0].source === 'estimate' && /0 past foods/.test(m.comment), m);

    r = await owner('POST', `meals/${id1}/analyze`, { note: 'Trader Joe\'s vegetable spring rolls, I ate 3', photos: [{ photo: jpeg(3000, 2), thumb: jpeg(300, 2) }, { photo: jpeg(3000, 3) }] });
    check('Analyze again takes a new note and 2 more photos', r.status === 200 && r.json.meal.status === 'waiting' && r.json.meal.photos === 3 &&
      r.json.meal.note === 'Trader Joe\'s vegetable spring rolls, I ate 3', r.json);
    check('the new photos are saved after the first one', ['', '-2', '-3'].every((n) => fs.existsSync(path.join(DATA, 'meals', uid, `${id1}${n}.jpg`))) &&
      fs.existsSync(path.join(DATA, 'meals', uid, `${id1}-2-thumb.jpg`)));
    m = await waitDone(owner, id1);
    check('Claude reads it again with all 3 photos and the note: the brand is in the name', m.status === 'done' && m.items[0].name === 'Vegetable spring rolls (Trader Joe\'s)' &&
      m.items[0].source === 'note' && /3 photos/.test(m.comment), m);
    r = await owner('GET', `meals/${id1}/photo?n=3&size=thumb`);
    check('photo 3 (sent without a thumbnail) is served', r.status === 200 || r.json === null);

    // ---- the limits
    r = await owner('POST', `meals/${id1}/analyze`, { photos: [1, 2, 3, 4].map((i) => ({ photo: jpeg(1000, i) })) });
    check('more than 6 photos in all is refused, saying how many can be added', r.status === 400 && /has 3, so you can add 3 more/.test(r.json.error.message), r.json);
    r = await owner('POST', `meals/${id1}/analyze`, { photos: [{ photo: Buffer.from('not a jpeg at all, long enough to look like something').toString('base64') }] });
    check('a photo that isn\'t a JPEG is refused, and nothing changes', r.status === 400 && (await owner('GET', 'meals')).json.meals.find((x) => x.id === id1).photos === 3, r.json);
    r = await owner('POST', `meals/${id1}/analyze`, { note: 'x'.repeat(900) });
    m = await waitDone(owner, id1);
    check('a long note is cut at 600 characters', m.note.length === 600, m.note.length);
    r = await owner('POST', `meals/${id1}/analyze`, { note: 'Trader Joe\'s vegetable spring rolls, I ate 3' });
    m = await waitDone(owner, id1);
    r = await client()('POST', `meals/${id1}/analyze`, {});
    check('signed out: refused', r.status === 401);

    // ---- the person sets the calories of the spring rolls: that's now the most trusted entry
    r = await owner('PATCH', `meals/${id1}`, { items: [{ name: 'Vegetable spring rolls (Trader Joe\'s)', amount: '3 rolls (255 g)', calories: 270 }] });
    check('a changed ingredient becomes "you"', r.status === 200 && r.json.meal.items[0].source === 'you' && r.json.meal.calories === 270, r.json);

    // ---- a meal with two foods: changing one keeps the other's source
    r = await owner('POST', 'meals', { date: '2026-11-29', note: 'plain plate', photos: [{ photo: jpeg(2000, 5) }] });
    const id2 = r.json.meal.id;
    m = await waitDone(owner, id2);
    const items = m.items.map((it, i) => (i === 1 ? { name: it.name, amount: it.amount, calories: 300 } : { name: it.name, amount: it.amount, calories: it.calories }));
    r = await owner('PATCH', `meals/${id2}`, { items });
    check('changing one ingredient: it becomes "you", the unchanged ones keep "estimate"', r.json.meal.items[1].source === 'you' &&
      r.json.meal.items[0].source === 'estimate' && r.json.meal.items[2].source === 'estimate', r.json.meal.items);
    r = await owner('PATCH', `meals/${id2}`, { items: items.map((it) => ({ ...it, source: 'label' })) });
    check('the app can\'t claim a source for itself', r.json.meal.items[1].source === 'you' && r.json.meal.items[0].source === 'estimate', r.json.meal.items);

    // ---- the history text
    let d = db();
    const hist = mealHistory(d, uid, 'none');
    d.close();
    const lines = hist.split('\n');
    check('history: newest first, one line per food (name | amount | calories | how | when)', lines[1].startsWith('- White rice | 1 cup (160 g) | 210 cal | estimate | Nov 29, 2026, in "Test plate"') &&
      hist.includes('- Vegetable spring rolls (Trader Joe\'s) | 3 rolls (255 g) | 270 cal | you set | Nov 28, 2026, in "Spring rolls"'), hist);
    check('the person\'s notes on past meals are in it', /My notes on past meals:\n- Nov 29, 2026, Test plate: "plain plate"\n- Nov 28, 2026, Spring rolls: "Trader Joe's vegetable spring rolls, I ate 3"/.test(hist), hist);
    d = db();
    check('the meal being read is left out of its own history', !mealHistory(d, uid, id1).includes('spring rolls (Trader'), mealHistory(d, uid, id1));
    d.close();

    // ---- the next time: "spring rolls" again, no brand -> the same food from history, with the calories the person set
    r = await owner('POST', 'meals', { date: '2026-12-02', note: 'spring rolls again', photos: [{ photo: jpeg(2000, 9) }] });
    const id3 = r.json.meal.id;
    m = await waitDone(owner, id3);
    check('next time: the same spring rolls from history, 270 calories, source "history"', m.status === 'done' && m.items[0].name === 'Vegetable spring rolls (Trader Joe\'s)' &&
      m.calories === 270 && m.items[0].source === 'history' && /from your history/.test(m.comment), m);
    check('Claude got the past foods with it', /\b[4-9] past foods/.test(m.comment), m.comment);

    // ---- an entry reused from history doesn't outrank the one the person set
    d = db();
    const h2 = mealHistory(d, uid, 'none');
    d.close();
    check('history keeps the person\'s own entry over the reused one', h2.includes('| 270 cal | you set | Nov 28, 2026') && !/spring rolls \(Trader Joe's\) \| [^\n]* \| history/.test(h2), h2);

    // ---- other accounts never see it
    const other = client();
    r = await other('POST', 'auth/signup', { email: 'other@example.com', password: 'secret123' });
    d = db();
    check('another account\'s history is empty', mealHistory(d, r.json.user.uid) === '');
    d.close();

    // ---- the scheduled task's path carries the history too
    r = await owner('POST', 'meals', { date: '2026-12-02', note: 'busy', photos: [{ photo: jpeg(1000, 4) }] });
    await sleep(300);
    const listed = JSON.parse(execFileSync('node', [QUEUE, 'waiting'], { env: { ...process.env, DATA_DIR: DATA }, encoding: 'utf8' }));
    check('meal-queue.js waiting: each meal has its history, and the format asks for a source', listed.meals.length === 1 &&
      /Vegetable spring rolls \(Trader Joe's\) \| 3 rolls \(255 g\) \| 270 cal \| you set/.test(listed.meals[0].history) && /"source": "history"/.test(listed.howToAnswer), listed);
    const saved = execFileSync('node', [QUEUE, 'save', listed.meals[0].id, '{"is_food":true,"title":"Rolls","ingredients":[{"name":"Vegetable spring rolls (Trader Joe\'s)","amount":"2 rolls","calories":180,"source":"history"}],"calories":180,"confidence":"high","comment":"From history."}'], { env: { ...process.env, DATA_DIR: DATA }, encoding: 'utf8' });
    m = (await owner('GET', 'meals')).json.meals.find((x) => x.id === listed.meals[0].id);
    check('and its answer keeps the source', /Rolls, 180 calories/.test(saved) && m.items[0].source === 'history', m);
  } catch (e) {
    console.error(e);
    fails.push('crashed');
  } finally {
    server.close();
    console.log(fails.length ? `\n${fails.length} FAILED: ${fails.join('; ')}` : '\nAll meal history checks passed.');
    process.exit(fails.length ? 1 : 0);
  }
})();
