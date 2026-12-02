// Several photos per meal and the ingredient breakdown, at the point where Claude is asked (server/meal-ai.js):
//   - all of a meal's photos go to Claude together, in one request, through Claude Code (signed in on the Mac) and
//     through the API key, with the instructions and the ingredient format (name, amount, calories);
//   - the answer is read into ingredients, and the total is always their sum (whatever total Claude wrote);
//   - cleanResult() (meals.js), used for the scheduled task's answers, does the same and still takes older answers.
// Nothing leaves the Mac: a stand-in program plays Claude Code (MEAL_CLAUDE_BIN) and a stand-in server plays the
// Claude API (ANTHROPIC_BASE_URL). Run: node test/meal-ingredients-test.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'meal-ingredients-test-'));
const STATE = path.join(DIR, 'state.json');
const LOG = path.join(DIR, 'calls.jsonl');
const FAKE = path.join(DIR, 'claude');
fs.writeFileSync(FAKE, `#!/usr/bin/env node
const fs = require('fs');
const st = JSON.parse(fs.readFileSync(${JSON.stringify(STATE)}, 'utf8'));
const args = process.argv.slice(2);
if (args[0] === 'auth' && args[1] === 'status') { process.stdout.write(JSON.stringify({ loggedIn: st.signedIn })); process.exit(0); }
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
  const lines = input.split('\\n').filter(Boolean);
  const content = JSON.parse(lines[0]).message.content;
  const images = content.filter((c) => c.type === 'image');
  const text = content.filter((c) => c.type === 'text').map((c) => c.text).join('\\n');
  const schema = JSON.parse(args[args.indexOf('--json-schema') + 1]);
  fs.appendFileSync(${JSON.stringify(LOG)}, JSON.stringify({ messages: lines.length, images: images.map((i) => i.source.data),
    mediaTypes: images.map((i) => i.source.media_type), textLast: content[content.length - 1].type === 'text', text, schema }) + '\\n');
  out({ type: 'result', subtype: 'success', is_error: false, result: JSON.stringify(st.answer), structured_output: st.answer });
});
`);
fs.chmodSync(FAKE, 0o755);
const setState = (s) => fs.writeFileSync(STATE, JSON.stringify(s));
const calls = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

process.env.MEAL_CLAUDE_BIN = FAKE;
delete process.env.MEAL_AI_FAKE;
delete process.env.ANTHROPIC_KEY_FILE;
delete process.env.ANTHROPIC_API_KEY;

const fails = [];
let passed = 0;
const check = (name, ok, detail) => {
  if (ok) passed += 1; else fails.push(name);
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${name}${ok || detail === undefined ? '' : '\n        ' + JSON.stringify(detail).slice(0, 600)}`);
};
const jpeg = (n, fill) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(n, fill)]);
const png = (n) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(n, 1)]);

// A mixed dish, with Claude's total off by 15 on purpose: the saved total must be the sum (845).
const BOWL = {
  is_food: true, title: 'Chicken burrito bowl',
  ingredients: [
    { name: 'Cilantro-lime white rice', amount: '1 cup (160 g)', calories: 210 },
    { name: 'Grilled chicken thigh', amount: '4 oz', calories: 190 },
    { name: 'Black beans', amount: '1/2 cup', calories: 110 },
    { name: 'Shredded Monterey Jack cheese', amount: '1/4 cup (28 g)', calories: 110 },
    { name: 'Guacamole', amount: '1/4 cup', calories: 120 },
    { name: 'Sour cream', amount: '2 tbsp', calories: 60 },
    { name: 'Tomato salsa', amount: '1/4 cup', calories: 20 },
    { name: 'Cooking oil (assumed)', amount: '1/2 tbsp', calories: 25 },
  ],
  calories: 860, confidence: 'medium', comment: 'Bowl from the side and the top; the menu shows the name.',
};
const SUM = BOWL.ingredients.reduce((t, it) => t + it.calories, 0);

(async () => {
  try {
    const { analyzeMeal, SYSTEM, SCHEMA } = require('../server/meal-ai.js');
    const claudeCode = require('../server/claude-code.js');
    const { cleanResult } = require('../server/meals.js');

    // ---- what Claude is asked for
    const props = SCHEMA.properties, ing = props.ingredients && props.ingredients.items;
    check('the answer format asks for ingredients, each with a name, an amount and calories',
      !!ing && ['name', 'amount', 'calories'].every((k) => ing.required.includes(k) && ing.properties[k]) && SCHEMA.required.includes('ingredients'), SCHEMA);
    check('...and the total after them (so it can be their sum)', Object.keys(props).indexOf('ingredients') < Object.keys(props).indexOf('calories'));
    check('the instructions explain several photos of one meal, never counted twice', /several photos/i.test(SYSTEM) && /same meal/.test(SYSTEM) && /twice/.test(SYSTEM));
    check('...ask for specific names and amounts with units', /specific/.test(SYSTEM) && /grams/.test(SYSTEM) && /cups/.test(SYSTEM));
    check('...say the total is exactly the sum, and a single food is one ingredient', /exactly the sum/.test(SYSTEM) && /single ingredient/.test(SYSTEM));

    // ---- Claude Code: three photos in one request
    setState({ signedIn: true, answer: BOWL });
    const plate = jpeg(3000, 1), top = jpeg(2500, 2), menu = png(2000);
    let r = await analyzeMeal([plate, top, menu], { note: 'no cheese on my side' });
    let c = calls();
    check('Claude Code: one request for the meal, not one per photo', c.length === 1 && c[0].messages === 1, c.length);
    check('...with all 3 photos, in order, as pictures', c[0].images.length === 3 && c[0].images[0] === plate.toString('base64') &&
      c[0].images[1] === top.toString('base64') && c[0].images[2] === menu.toString('base64'), c[0].mediaTypes);
    check('...each with its own picture type (JPEG, PNG)', JSON.stringify(c[0].mediaTypes) === JSON.stringify(['image/jpeg', 'image/jpeg', 'image/png']), c[0].mediaTypes);
    check('...then the question, saying there are 3 photos of the same meal, with the note',
      c[0].textLast && /3 photos of my meal, all of the same meal/.test(c[0].text) && /no cheese on my side/.test(c[0].text) && c[0].text.includes(SYSTEM.slice(0, 60)), c[0].text.slice(-300));
    check('...asking for the ingredient format', !!c[0].schema.properties.ingredients && c[0].schema.properties.ingredients.items.required.includes('amount'));
    check('the answer: dish name, every ingredient with name, amount and calories', r.title === 'Chicken burrito bowl' && r.items.length === 8 &&
      r.items.every((it, i) => it.name === BOWL.ingredients[i].name && it.amount === BOWL.ingredients[i].amount && it.calories === BOWL.ingredients[i].calories), r.items);
    check(`the total is the sum of the ingredients (${SUM}), not Claude's ${BOWL.calories}`, r.calories === SUM && SUM === 845, r.calories);
    check('the answer says who read it', r.model === 'claude-code:opus', r.model);

    // one photo (a Buffer, as before) still works, and a single food comes back as one line
    setState({ signedIn: true, answer: { is_food: true, title: 'Can of cola', ingredients: [{ name: 'Coca-Cola', amount: '12 fl oz can', calories: 140 }], calories: 140, confidence: 'high', comment: 'Label.' } });
    r = await analyzeMeal(jpeg(1000, 3));
    c = calls();
    check('one photo: one picture, and the question says "my meal"', c.length === 2 && c[1].images.length === 1 && /Here is my meal\./.test(c[1].text), c[1] && c[1].text.slice(-120));
    check('a single food comes back as one line, total = that line', r.items.length === 1 && r.items[0].amount === '12 fl oz can' && r.calories === 140, r);

    // not food: no ingredients, 0 calories
    setState({ signedIn: true, answer: { is_food: false, title: 'A receipt', ingredients: [{ name: 'Paper', amount: '1', calories: 5 }], calories: 0, confidence: 'high', comment: 'Only a receipt.' } });
    r = await analyzeMeal([jpeg(800, 4)]);
    check('no food in the photos: 0 calories and no ingredients', r.isFood === false && r.calories === 0 && r.items.length === 0, r);

    // nothing to read
    let err = null;
    try { await analyzeMeal([]); } catch (e) { err = e; }
    check('no photos at all: a clear error, no request', err && err.code === 'bad-request' && calls().length === 3, err && err.message);

    // ---- the API key: signed out of Claude Code, so the request goes to the (stand-in) Claude API
    const seen = [];
    const api = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        seen.push({ url: req.url, key: req.headers['x-api-key'], body: JSON.parse(body) });
        res.writeHead(200, { 'Content-Type': 'application/json', 'request-id': 'req_test' });
        res.end(JSON.stringify({ id: 'msg_test', type: 'message', role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'end_turn', stop_sequence: null,
          content: [{ type: 'text', text: JSON.stringify(BOWL) }], usage: { input_tokens: 10, output_tokens: 10 } }));
      });
    });
    await new Promise((ok) => api.listen(0, '127.0.0.1', ok));
    process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${api.address().port}`;
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test-not-a-real-key';
    setState({ signedIn: false, answer: BOWL });
    claudeCode.forget();
    r = await analyzeMeal([plate, top], { note: '' });
    api.close();
    const body = seen[0] && seen[0].body;
    const content = body ? body.messages[0].content : [];
    check('API: one request to /v1/messages', seen.length === 1 && /^\/v1\/messages/.test(seen[0].url), seen.map((s) => s.url));
    check('...with both photos as pictures, in order, then the question', content.length === 3 && content[0].type === 'image' && content[1].type === 'image' &&
      content[0].source.data === plate.toString('base64') && content[1].source.data === top.toString('base64') && content[2].type === 'text' &&
      /2 photos of my meal/.test(content[2].text), content.map((x) => x.type));
    check('...the instructions as the system prompt and the ingredient format as the answer format', body.system === SYSTEM &&
      !!body.output_config.format.schema.properties.ingredients, body.output_config);
    check('...answer read the same way: ingredients, total = their sum', r.items.length === 8 && r.calories === SUM && r.model === 'claude-opus-5-5', r);
    check('no Claude Code request was made while signed out', calls().length === 3);

    // ---- cleanResult (meals.js): the scheduled task's answers, and anything saved
    let x = cleanResult(BOWL);
    check('cleanResult: ingredients kept, total = their sum', x.items.length === 8 && x.calories === SUM && x.items[3].amount === '1/4 cup (28 g)', x);
    x = cleanResult({ is_food: true, title: 'Taco', items: [{ name: 'Taco', portion: '1 taco', calories: 170 }], calories: 999 });
    check('cleanResult: an older answer (items, portion) still works; the total is the sum', x.items[0].amount === '1 taco' && x.calories === 170, x);
    x = cleanResult({ is_food: true, title: 'Soup', calories: 250, ingredients: [] });
    check('cleanResult: no ingredients, a total: kept as is', x.items.length === 0 && x.calories === 250, x);
    x = cleanResult({ is_food: true, title: 'Plate', ingredients: [{ name: '  Rice ', amount: ' 1 cup ', calories: 200.6 }, { name: '', calories: 50 }, { name: 'Oil', calories: -20 }] });
    check('cleanResult: names trimmed, nameless lines dropped, calories whole and never negative', x.items.length === 2 && x.items[0].name === 'Rice' &&
      x.items[0].amount === '1 cup' && x.items[0].calories === 201 && x.items[1].calories === 0 && x.calories === 201, x);
    x = cleanResult({ is_food: false, title: 'A cat', ingredients: [{ name: 'Cat', calories: 300 }], calories: 300 });
    check('cleanResult: not food means 0 calories and no ingredients', x.isFood === false && x.calories === 0 && x.items.length === 0, x);
    err = null;
    try { cleanResult({ is_food: true, title: 'Nothing' }); } catch (e) { err = e; }
    check('cleanResult: food with neither ingredients nor a total is refused', !!err && /ingredients/.test(err.message), err && err.message);
    x = cleanResult({ is_food: true, ingredients: Array.from({ length: 60 }, (_, i) => ({ name: 'Bit ' + i, amount: '1 g', calories: 1 })) });
    check('cleanResult: at most 40 ingredients, total of those kept', x.items.length === 40 && x.calories === 40, x.items.length);
  } catch (e) {
    console.error(e);
    fails.push('crashed');
  } finally {
    fs.rmSync(DIR, { recursive: true, force: true });
    console.log(`\n${passed} passed, ${fails.length} failed${fails.length ? ': ' + fails.join('; ') : ''}`);
    process.exit(fails.length ? 1 : 0);
  }
})();
