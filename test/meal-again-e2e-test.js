// Analyze again with more to go on, and foods remembered from history, in headless Chrome through the Mac's own
// server: the Analyze again panel (the note filled in to change, the photos already there, add and remove new ones,
// Cancel changes nothing), Claude reading it again with all of it, where each ingredient's calories came from
// ("from your note", "from your history", "you set this"), and the next "spring rolls" coming back as the same brand.
// Claude is faked (MEAL_AI_FAKE=1, which plays the history rule). Throwaway data folder and account.
// Run: node test/meal-again-e2e-test.js   (needs Google Chrome and playwright-core; SHOTS=dir saves screenshots)
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'workout-meal-again-e2e-'));
process.env.DATA_DIR = DATA;
process.env.RATE_LIMIT_SCALE = '20';
process.env.MEAL_AI_FAKE = '1';
process.env.MEAL_AI_FAKE_DELAY_MS = '700';
const { start } = require('../server/server.js');
const SHOTS = process.env.SHOTS || '';

// A plate-ish PNG: a light circle on a dark table (variant changes the colors, so photos differ).
function makePng(w, h, variant = 0) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * (w * 3 + 1) + 1 + x * 3, inside = (x - w / 2) ** 2 + (y - h / 2) ** 2 < (Math.min(w, h) * 0.4) ** 2;
    raw[i] = inside ? 240 - variant * 40 : 40; raw[i + 1] = inside ? 200 : 60 + variant * 25; raw[i + 2] = inside ? 150 + variant * 20 : 70;
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

(async () => {
  const server = await start(0, '127.0.0.1');
  const ORIGIN = `http://127.0.0.1:${server.address().port}/`;
  const fails = [];
  const check = (name, ok, detail) => { if (!ok) fails.push(name); console.log(`${ok ? 'pass' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : '\n      ' + JSON.stringify(detail)}`); };
  const shot = async (page, name) => { if (SHOTS) { await page.waitForTimeout(400); await page.screenshot({ path: path.join(SHOTS, name + '.png') }); } };
  await fetch(ORIGIN + 'api/auth/signup', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Workout-Client': '1' }, body: JSON.stringify({ email: 'owner@example.com', password: 'ownerpass1' }) });
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  const errors = [], outside = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', (d) => d.accept());
  await ctx.route(/gstatic\.com\/firebasejs\/|googleapis\.com|firebaseio\.com|firebaseapp\.com|anthropic\.com/, (r) => { outside.push(r.request().url()); r.abort(); });
  const visible = (id) => page.evaluate((id) => { const e = document.getElementById(id); if (!e || e.classList.contains('hidden')) return false; for (let x = e; x; x = x.parentElement) if (getComputedStyle(x).display === 'none') return false; return true; }, id);
  const meal = (id) => page.evaluate((id) => MEALS.list.find(m => m.id === id), id);
  const png = (v, name) => ({ name: (name || 'p' + v) + '.png', mimeType: 'image/png', buffer: makePng(1200, 900, v) });
  const logMeal = async (note, v) => {
    await page.click('#mobile-slide-2 [data-meals-log]');
    await page.waitForSelector('#logMealModal:not(.hidden)');
    await page.setInputFiles('#logMealUpload', [png(v)]);
    await page.waitForFunction(() => mealsPending && mealsPending.length === 1 && !document.getElementById('logMealSubmit').disabled, null, { timeout: 8000 });
    await page.fill('#logMealNote', note);
    await page.click('#logMealSubmit');
    await page.waitForSelector('#logMealModal.hidden', { state: 'attached', timeout: 8000 });
    const id = await page.evaluate(() => MEALS.list[MEALS.list.length - 1].id);
    await page.waitForFunction((id) => { const m = MEALS.list.find(x => x.id === id); return m && m.status === 'done'; }, id, { timeout: 15000 });
    return id;
  };
  const items = () => page.$$eval('#mealDetailItems li:not(.meal-items-head):not(.meal-items-total)', (els) => els.map(e => e.innerText.replace(/\s+/g, ' ').trim()));

  try {
    await page.goto(ORIGIN);
    await page.waitForFunction(() => !document.getElementById('authModal').classList.contains('hidden'), null, { timeout: 15000 });
    await page.fill('#loginEmail', 'owner@example.com'); await page.fill('#loginPassword', 'ownerpass1'); await page.click('#loginBtn');
    await page.waitForFunction(() => !document.getElementById('profileModal').classList.contains('hidden'), null, { timeout: 15000 });
    await page.fill('#setupAge', '30'); await page.fill('#setupHeightFt', '5'); await page.fill('#setupHeightIn', '10'); await page.fill('#setupWeight', '176');
    await page.click('#saveProfileBtn');
    await page.waitForFunction(() => !document.getElementById('appContent').classList.contains('hidden') && MEALS.enabled === true, null, { timeout: 15000 });
    await page.waitForTimeout(500);
    if (await visible('weightLoggingModal')) await page.click('#closeWeightModal');
    for (let i = 0; i < 5 && !(await page.evaluate(() => document.getElementById('mobile-slide-2').classList.contains('active'))); i++) { await page.click('.mobile-indicator:nth-child(2)'); await page.waitForTimeout(700); }
    check('Log food\'s note says a brand helps and takes 600 characters', (await page.getAttribute('#logMealNote', 'maxlength')) === '600' && /brand/.test(await page.getAttribute('#logMealNote', 'placeholder')));

    // ---- first time: "spring rolls", a plain estimate
    const id = await logMeal('spring rolls', 0);
    await page.click(`#mobile-slide-2 [data-meal-id="${id}"]`);
    await page.waitForSelector('#mealDetailModal:not(.hidden)');
    let it = await items();
    check('first time: "Spring rolls", an estimate (no tag)', it.length === 1 && /^Spring rolls 3 rolls 210$/.test(it[0]), it);

    // ---- Analyze again opens the panel
    await page.click('#mealDetailAgain');
    check('Analyze again opens a panel instead of sending right away', await visible('mealAgain') && !(await visible('mealDetailActions')) && (await meal(id)).status === 'done');
    check('the note is there to change', (await page.inputValue('#mealAgainNote')) === 'spring rolls' && (await page.getAttribute('#mealAgainNote', 'maxlength')) === '600');
    check('the photo already saved shows (no remove), with Add photo', (await page.$$('#mealAgainPhotos .meal-pic.kept')).length === 1 && !(await page.$('#mealAgainPhotos .meal-pic.kept .meal-pic-remove')) &&
      await page.isVisible('#mealAgainPhotos .meal-pic-add'));
    await page.setInputFiles('#mealAgainAdd', [png(1, 'package'), png(2, 'label')]);
    await page.waitForFunction(() => mealAgainPending && mealAgainPending.length === 2, null, { timeout: 8000 });
    check('two new photos, numbered after the first, each removable', (await page.$$('#mealAgainPhotos [data-again-remove]')).length === 2 && /2 new photos\. Claude looks at all 3 together\./.test(await page.textContent('#mealAgainHint')));
    await page.click('#mealAgainPhotos [data-again-remove="1"]');
    check('removing one leaves one new photo', (await page.$$('#mealAgainPhotos [data-again-remove]')).length === 1);
    await page.fill('#mealAgainNote', "Trader Joe's vegetable spring rolls, I ate 3");
    await shot(page, '01-analyze-again-panel');

    // Cancel first: nothing changes
    await page.click('#mealAgainCancel');
    check('Cancel closes the panel and changes nothing', !(await visible('mealAgain')) && await visible('mealDetailActions') && (await meal(id)).note === 'spring rolls' && (await meal(id)).photos === 1);
    await page.click('#mealDetailAgain');
    check('opening it again starts fresh', (await page.inputValue('#mealAgainNote')) === 'spring rolls' && (await page.$$('#mealAgainPhotos [data-again-remove]')).length === 0);
    await page.setInputFiles('#mealAgainAdd', [png(1, 'package')]);
    await page.waitForFunction(() => mealAgainPending && mealAgainPending.length === 1, null, { timeout: 8000 });
    await page.fill('#mealAgainNote', "Trader Joe's vegetable spring rolls, I ate 3");
    await page.click('#mealAgainGo');
    await page.waitForFunction((id) => { const m = MEALS.list.find(x => x.id === id); return m && m.status === 'waiting'; }, id, { timeout: 8000 });
    check('Analyze again sends it: waiting, with 2 photos and the new note', !(await visible('mealAgain')) && (await meal(id)).photos === 2 && (await meal(id)).note.startsWith('Trader Joe'));
    await page.waitForFunction((id) => { const m = MEALS.list.find(x => x.id === id); return m && m.status === 'done'; }, id, { timeout: 15000 });
    await page.waitForTimeout(300);
    it = await items();
    check('the new answer has the brand, tagged "from your note"', it.length === 1 && it[0].includes("Vegetable spring rolls (Trader Joe's)") && it[0].includes('from your note'), it);
    check('both photos show in the strip', (await page.$$('#mealDetailThumbs .meal-thumb')).length === 2);
    await shot(page, '02-after-analyze-again');

    // ---- the person sets the calories
    await page.click('#mealDetailEdit');
    await page.fill('#mealEditItems .meal-edit-row:nth-child(1) .ing-amount', '3 rolls (255 g)');
    await page.fill('#mealEditItems .meal-edit-row:nth-child(1) .ing-cal', '270');
    await page.click('#mealEditSave');
    await page.waitForFunction((id) => { const m = MEALS.list.find(x => x.id === id); return m && m.calories === 270; }, id, { timeout: 8000 });
    it = await items();
    check('a changed ingredient says "you set this"', it[0].includes('you set this') && /270$/.test(it[0]), it);
    await page.click('#closeMealDetail');

    // ---- the next time: just "spring rolls"
    const id2 = await logMeal('spring rolls', 3);
    await page.click(`#mobile-slide-2 [data-meal-id="${id2}"]`);
    await page.waitForSelector('#mealDetailModal:not(.hidden)');
    it = await items();
    check('next time: the same Trader Joe\'s spring rolls at 270, "from your history"', it.length === 1 && it[0].includes("Vegetable spring rolls (Trader Joe's)") && it[0].includes('from your history') && /270$/.test(it[0]), it);
    check('the history tag stands out', await page.$eval('#mealDetailItems .src-tag.history', (e) => getComputedStyle(e).backgroundColor !== getComputedStyle(e.parentElement).backgroundColor));
    check('Claude says so in its comment', /from your history/.test(await page.textContent('#mealDetailComment')));
    await shot(page, '03-from-history');

    // ---- small phone: the panel fits
    await page.click('#mealDetailAgain');
    await page.setViewportSize({ width: 320, height: 700 });
    await page.waitForTimeout(300);
    const over = await page.evaluate(() => [...document.querySelectorAll('#mealAgain *')].filter(el => { const r = el.getBoundingClientRect(); return r.width && r.right > 321; }).map(el => el.id || el.className).slice(0, 5));
    check('320px wide: the panel fits', over.length === 0, over);
    await shot(page, '04-panel-320');
    await page.click('#mealAgainCancel');
    check('no page errors', errors.length === 0, errors);
    check('nothing went to Google, Firebase or Anthropic', outside.length === 0, outside);
  } catch (e) {
    console.error(e);
    fails.push('crashed');
  } finally {
    await browser.close();
    server.close();
    console.log(fails.length ? `\n${fails.length} FAILED: ${fails.join('; ')}` : '\nAll analyze-again checks passed.');
    process.exit(fails.length ? 1 : 0);
  }
})();
