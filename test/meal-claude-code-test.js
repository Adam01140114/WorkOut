// Meal photos read through Claude Code (signed in on the Mac) instead of an API key. A stand-in program plays
// Claude Code (MEAL_CLAUDE_BIN): it checks what it's sent and answers like the real one; nothing leaves the Mac.
// Run: node test/meal-claude-code-test.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'meal-cc-test-'));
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
  if (!st.signedIn) { out({ type: 'result', is_error: true, result: 'Not logged in · Please run /login' }); return; }
  const content = JSON.parse(input.split('\\n')[0]).message.content;
  const img = content.find((c) => c.type === 'image');
  const text = content.find((c) => c.type === 'text').text;
  const schema = JSON.parse(args[args.indexOf('--json-schema') + 1]);
  fs.appendFileSync(${JSON.stringify(LOG)}, JSON.stringify({ image: !!img && img.source.data.length > 50, mediaType: img && img.source.media_type,
    model: args[args.indexOf('--model') + 1], noTools: args[args.indexOf('--tools') + 1] === '', schemaOk: schema.required.includes('calories'),
    hasInstructions: /You estimate the calories/.test(text), note: /extra cheese/.test(text) }) + '\\n');
  const answer = { is_food: true, title: 'Bean burrito', calories: 723, items: [{ name: 'Burrito', portion: '1 large', calories: 723 }], confidence: 'high', comment: 'Looks like a large burrito.' };
  out({ type: 'result', subtype: 'success', is_error: false, result: JSON.stringify(answer), structured_output: answer });
});
`);
fs.chmodSync(FAKE, 0o755);
fs.writeFileSync(STATE, JSON.stringify({ signedIn: true }));
process.env.MEAL_CLAUDE_BIN = FAKE;
delete process.env.ANTHROPIC_API_KEY;
delete process.env.ANTHROPIC_KEY_FILE;
delete process.env.MEAL_AI_FAKE;
const { analyzeMeal, available } = require('../server/meal-ai.js');
const claudeCode = require('../server/claude-code.js');

let passed = 0, failed = 0;
const check = (name, ok, detail) => { if (ok) { passed++; console.log('  ok  ', name); } else { failed++; console.log('  FAIL', name, detail === undefined ? '' : JSON.stringify(detail).slice(0, 300)); } };
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(400, 7)]);

(async () => {
  try {
    check('signed in: something can read photos', await available() === true);
    const r = await analyzeMeal(JPEG, { note: 'extra cheese' });
    check('Claude Code reads the photo (no API key on the Mac)', r.title === 'Bean burrito' && r.calories === 723 && r.isFood && r.model === 'claude-code:opus', r);
    const call = JSON.parse(fs.readFileSync(LOG, 'utf8').trim().split('\n').pop());
    check('it gets the photo, the instructions, the note and the answer format', call.image && call.mediaType === 'image/jpeg' && call.hasInstructions && call.note && call.schemaOk, call);
    check('headless: no tools, Opus', call.noTools && call.model === 'opus', call);

    fs.writeFileSync(STATE, JSON.stringify({ signedIn: false }));
    claudeCode.forget();
    check('signed out and no key: nothing can read photos (they wait)', await available() === false);
    let err = null;
    try { await analyzeMeal(JPEG, {}); } catch (e) { err = e; }
    check('...and a photo waits with a clear reason', err && err.code === 'no-key' && /signed in/.test(err.message), err && [err.code, err.message]);

    fs.writeFileSync(STATE, JSON.stringify({ signedIn: true }));
    claudeCode.forget();
    check('signing in again is noticed without a restart', await available() === true && (await analyzeMeal(JPEG, {})).calories === 723);
  } catch (e) { failed++; console.log('  FAIL (exception)', e.stack); }
  finally {
    fs.rmSync(DIR, { recursive: true, force: true });
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
  }
})();
