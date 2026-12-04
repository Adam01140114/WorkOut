// Log food with photos, in headless Chrome, through the Mac's own server (as on the Tailscale link):
// the Take photo / Upload photos screen, several photos per meal (thumbnails, remove, add, at most 6), the Meals
// card, the meal details (photo strip, ingredients with amounts and the total, editing them, older meals, a photo
// Claude couldn't read, delete), the day total counting as food eaten, and the desktop layout. Claude is faked (MEAL_AI_FAKE=1); nothing goes to the API,
// Google or Firebase. Uses a throwaway data folder.
// Run: node test/meals-e2e-test.js   (needs Google Chrome and playwright-core; SHOTS=dir saves screenshots)
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'workout-meals-e2e-'));
process.env.DATA_DIR = DATA;
process.env.RATE_LIMIT_SCALE = '20';
process.env.MEAL_AI_FAKE = '1';
process.env.MEAL_AI_FAKE_DELAY_MS = '1200';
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
  const shot = async (page, name) => { if (SHOTS) { await page.waitForTimeout(450); await page.screenshot({ path: path.join(SHOTS, name + '.png') }); } };
  const api = (route, body) => fetch(ORIGIN + 'api/' + route, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Workout-Client': '1' }, body: JSON.stringify(body) });
  // The Mac's owner is its oldest account.
  await api('auth/signup', { email: 'owner@example.com', password: 'ownerpass1' });

  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  const open = async (viewport, mobile) => {
    const ctx = await browser.newContext({ viewport, isMobile: mobile, hasTouch: mobile });
    const page = await ctx.newPage();
    page.__errors = []; page.__outside = [];
    page.on('pageerror', (e) => page.__errors.push(e.message));
    page.on('dialog', (d) => d.accept());
    await ctx.route(/gstatic\.com\/firebasejs\/|googleapis\.com|firebaseio\.com|firebaseapp\.com|anthropic\.com/, (r) => { page.__outside.push(r.request().url()); r.abort(); });
    return { ctx, page };
  };
  const visible = (page, id) => page.evaluate((id) => { const e = document.getElementById(id); if (!e || e.classList.contains('hidden')) return false; for (let x = e; x; x = x.parentElement) if (getComputedStyle(x).display === 'none') return false; return true; }, id);
  const signIn = async (page) => {
    await page.goto(ORIGIN);
    await page.waitForFunction(() => !document.getElementById('authModal').classList.contains('hidden'), null, { timeout: 15000 });
    await page.fill('#loginEmail', 'owner@example.com');
    await page.fill('#loginPassword', 'ownerpass1');
    await page.click('#loginBtn');
  };
  const waitApp = async (page) => {
    await page.waitForFunction(() => !document.getElementById('appContent').classList.contains('hidden') && typeof userProfile !== 'undefined' && userProfile, null, { timeout: 15000 });
    await page.waitForTimeout(600);
    if (await visible(page, 'weightLoggingModal')) await page.click('#closeWeightModal');
  };
  const nutritionTab = async (page) => {
    for (let i = 0; i < 5; i++) {
      await page.click('.mobile-indicator:nth-child(2)');
      await page.waitForTimeout(800);
      if (await page.evaluate(() => document.getElementById('mobile-slide-2').classList.contains('active'))) return;
    }
    throw new Error('the Nutrition tab would not stay open');
  };
  const card = '#mobile-slide-2 [data-meals-card]';

  try {
    let { ctx, page } = await open({ width: 390, height: 844 }, true);
    await signIn(page);
    await page.waitForFunction(() => !document.getElementById('profileModal').classList.contains('hidden'), null, { timeout: 15000 });
    await page.fill('#setupAge', '30'); await page.fill('#setupHeightFt', '5'); await page.fill('#setupHeightIn', '10'); await page.fill('#setupWeight', '176');
    await page.click('#saveProfileBtn');
    await waitApp(page);
    await page.waitForFunction(() => MEALS.enabled === true, null, { timeout: 10000 });
    await nutritionTab(page);
    check('the Meals card shows on the Nutrition tab', await page.isVisible(card) && (await page.textContent(`${card} [data-meals-title]`)) === 'Meals');
    check('the My Foods card is gone (Meals, Calorie Deficit, then Grocery List)', !(await page.$('#mobileFoodChart')) && !/My Foods/.test(await page.textContent('#mobile-slide-2')) &&
      await page.evaluate(() => { const c = [...document.querySelectorAll('#mobile-slide-2 .m-card h2')].map(h => h.textContent); return c.indexOf('Calorie Deficit') === c.indexOf('Grocery List') - 1; }));
    check('empty day: says how to start', /Nothing logged yet today/.test(await page.textContent(`${card} [data-meals-grid]`)));

    const browserInput = await ctx.newCDPSession(page);
    const cardTitle = page.locator(`${card} h2`);
    await cardTitle.scrollIntoViewIfNeeded();
    const titleBox = await cardTitle.boundingBox();
    const swipe = async (dx) => {
      const x = dx < 0 ? 265 : 105, y = Math.round(titleBox.y + titleBox.height / 2);
      await browserInput.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      await browserInput.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + dx, y }] });
      await browserInput.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    };
    await swipe(-110);
    check('swipe left goes to yesterday and keeps Nutrition active',
      (await page.textContent(`${card} [data-meals-day]`)) === 'Yesterday' && await page.isVisible(card));
    await page.click(`${card} [data-meals-log]`);
    check('Log food opened from yesterday defaults to that day',
      await page.inputValue('#logMealDate') === await page.evaluate(() => shiftDay(todayStr(), -1)));
    await page.click('#closeLogMeal');
    await swipe(110);
    await swipe(110);
    check('swipe right goes to today and stops there',
      (await page.textContent(`${card} [data-meals-day]`)) === 'Today' && await page.isDisabled(`${card} [data-meals-next]`));

    // ---- Log food: the photo screen
    await page.click(`${card} [data-meals-log]`);
    await page.waitForSelector('#logMealModal:not(.hidden)');
    check('Log food opens the photo screen', await visible(page, 'logMealPick'));
    const choices = await page.$$eval('#logMealPick .photo-choice span', (els) => els.map((e) => e.textContent));
    check('with "Take photo" and "Upload photos"', JSON.stringify(choices) === '["Take photo","Upload photos"]', choices);
    check('Take photo opens the camera; Upload photos the library, several at once', await page.evaluate(() =>
      document.getElementById('logMealCamera').getAttribute('capture') === 'environment' && !document.getElementById('logMealUpload').hasAttribute('capture') &&
      document.getElementById('logMealUpload').multiple && !document.getElementById('logMealCamera').multiple));
    await shot(page, '01-phone-log-food');

    // ---- several photos of one meal: thumbnails, remove one, add more, at most 6
    const plate = { name: 'plate.png', mimeType: 'image/png', buffer: makePng(2400, 1800, 0) };
    const topView = { name: 'top.png', mimeType: 'image/png', buffer: makePng(1200, 1200, 1) };
    const label = { name: 'label.png', mimeType: 'image/png', buffer: makePng(900, 1400, 2) };
    await page.setInputFiles('#logMealUpload', [plate, topView, label]);
    await page.waitForSelector('#logMealReview:not(.hidden)', { timeout: 8000 });
    await page.waitForFunction(() => mealsPending && mealsPending.length === 3 && !document.getElementById('logMealSubmit').disabled, null, { timeout: 8000 });
    const tiles = () => page.$$eval('#logMealPhotos .meal-pic:not(.meal-pic-add) img', (els) => els.map((e) => e.getAttribute('src')));
    let srcs = await tiles();
    check('3 photos picked at once: 3 thumbnails, numbered, each with a remove button', srcs.length === 3 &&
      (await page.$$('#logMealPhotos [data-remove]')).length === 3 && (await page.$$eval('#logMealPhotos .meal-pic-num', (e) => e.map((x) => x.textContent))).join() === '1,2,3');
    check('the remove buttons say which photo', (await page.getAttribute('#logMealPhotos [data-remove="1"]', 'aria-label')) === 'Remove photo 2');
    check('an "Add photo" tile for more (library or camera), and the hint', await page.isVisible('#logMealPhotos .meal-pic-add') &&
      await page.evaluate(() => document.getElementById('logMealAdd').multiple && !document.getElementById('logMealAdd').hasAttribute('capture')) &&
      /3 photos of the same meal/.test(await page.textContent('#logMealPhotosHint')));
    const prepared = await page.evaluate(() => new Promise((ok) => { const i = new Image(); i.onload = () => ok({ w: i.naturalWidth, h: i.naturalHeight, jpeg: i.src.startsWith('data:image/jpeg') }); i.src = mealsPending[0].full; }));
    check('each photo is shrunk to 1568px on its long side, as a JPEG', prepared.w === 1568 && prepared.h === 1176 && prepared.jpeg, prepared);
    await shot(page, '02-phone-three-photos');
    await page.click('#logMealPhotos [data-remove="1"]');
    let after = await tiles();
    check('remove photo 2: the others stay, in order', after.length === 2 && after[0] === srcs[0] && after[1] === srcs[2], after.length);
    await page.setInputFiles('#logMealAdd', { name: 'top-again.png', mimeType: 'image/png', buffer: makePng(1000, 1000, 3) });
    await page.waitForFunction(() => mealsPending.length === 3);
    check('add one more with "Add photo"', (await tiles()).length === 3);
    await page.setInputFiles('#logMealAdd', [1, 2, 3, 4].map((n) => ({ name: `extra${n}.png`, mimeType: 'image/png', buffer: makePng(600, 600, n) })));
    await page.waitForFunction(() => mealsPending.length === 6 && !document.getElementById('logMealSubmit').disabled);
    check('at most 6: the 7th is left out, with a plain note', (await tiles()).length === 6 && !(await page.$('#logMealPhotos .meal-pic-add')) &&
      /up to 6 photos, so 1 photo was left out/.test(await page.textContent('#logMealStatus')) && /most for one meal/.test(await page.textContent('#logMealPhotosHint')));
    await shot(page, '03-phone-six-photos');
    for (let i = 0; i < 3; i++) await page.click('#logMealPhotos [data-remove="3"]');
    check('back to 3 photos, and the note is gone', (await tiles()).length === 3 && !(await page.textContent('#logMealStatus')).trim());
    await page.fill('#logMealNote', 'large plate');
    await shot(page, '04-phone-review');
    await page.click('#logMealSubmit');
    await page.waitForSelector('#logMealModal.hidden', { state: 'attached', timeout: 10000 });
    check('Log meal closes the screen', true);
    await page.waitForSelector(`${card} .meal-tile`);
    check('the new meal shows at once, waiting for Claude, with "3 photos"', /Waiting for Claude/.test(await page.textContent(`${card} .meal-tile`)) &&
      /3 photos/.test(await page.textContent(`${card} .meal-tile .meal-time`)));
    await shot(page, '05-phone-waiting');

    const { DatabaseSync } = require('node:sqlite');
    let db = new DatabaseSync(path.join(DATA, 'workout.db'), { readOnly: true });
    const row = db.prepare('SELECT * FROM meals').get();
    const mealFiles = ['', '-2', '-3'].flatMap((n) => [path.join(DATA, 'meals', row.uid, `${row.id}${n}.jpg`), path.join(DATA, 'meals', row.uid, `${row.id}${n}-thumb.jpg`)]);
    const photoFile = mealFiles[0];
    check('the Mac keeps all 3 photos and their thumbnails', row.photos === 3 && mealFiles.every((f) => fs.existsSync(f)) &&
      fs.statSync(mealFiles[1]).size < fs.statSync(mealFiles[0]).size, row.photos);
    check('with the note and today\'s date', row.note === 'large plate' && row.date === await page.evaluate(() => todayStr()), row);
    db.close();

    // ---- Claude's answer arrives (the page checks back by itself)
    await page.waitForFunction((c) => /640 calories/.test(document.querySelector(c + ' .meal-tile').textContent), card, { timeout: 15000 });
    check('Claude\'s calories appear on the photo by themselves', true);
    check('the day total counts it (1 meal, however many photos)', (await page.textContent(`${card} [data-meals-total]`)) .startsWith('640calories eaten1 meal'), await page.textContent(`${card} [data-meals-total]`));
    check('and so does food eaten everywhere (Calorie Deficit)', await page.evaluate(() => computeFoodCaloriesForDate(todayStr()) === 640 && deficitDay(todayStr(), makeMaintenanceLookup()).logged === true));
    await shot(page, '06-phone-meals-card');

    // ---- one meal: its photos, name, ingredients (name, amount, calories) and the total
    await page.click(`${card} .meal-tile`);
    await page.waitForSelector('#mealDetailModal:not(.hidden)');
    const itemRows = await page.$$eval('#mealDetailItems li', (els) => els.map((e) => e.textContent));
    check('tap a meal: its name, calories and ingredients with amounts, then the total', (await page.textContent('#mealDetailTitle')) === 'Test plate' &&
      /640/.test(await page.textContent('#mealDetailCalories')) && itemRows.length === 5 && /3 ingredients/.test(itemRows[0]) &&
      /White rice1 cup \(160 g\)210/.test(itemRows[1]) && /Teriyaki sauce2 tbsp150/.test(itemRows[3]) && itemRows[4] === 'Total640', itemRows);
    check('the full photo loads', await page.evaluate(() => new Promise((ok) => { const i = document.getElementById('mealDetailPhoto'); if (i.complete && i.naturalWidth) ok(i.naturalWidth === 1568); else i.onload = () => ok(i.naturalWidth === 1568); })));
    check('a strip with all 3 photos, the first one shown', (await page.$$('#mealDetailThumbs .meal-thumb')).length === 3 && await page.isVisible('#mealDetailThumbs') &&
      (await page.getAttribute('#mealDetailThumbs [data-photo-n="1"]', 'aria-current')) === 'true');
    await shot(page, '07-phone-detail');
    await page.click('#mealDetailThumbs [data-photo-n="3"]');
    check('tap photo 3: it shows big', /[?&]n=3/.test(await page.getAttribute('#mealDetailPhoto', 'src')) &&
      (await page.getAttribute('#mealDetailThumbs [data-photo-n="3"]', 'aria-current')) === 'true' &&
      await page.evaluate(() => new Promise((ok) => { const i = document.getElementById('mealDetailPhoto'); const done = () => ok(i.naturalWidth === 1000); if (i.complete && i.naturalWidth) done(); else i.onload = done; })));
    await shot(page, '08-phone-detail-photo3');

    // ---- edit: change an ingredient, add one, remove one, rename; the total follows
    await page.click('#mealDetailEdit');
    check('Edit shows the name and every ingredient (name, amount, calories)', await visible(page, 'mealEdit') && !(await visible(page, 'mealDetailRead')) &&
      (await page.inputValue('#mealEditName')) === 'Test plate' && (await page.$$('#mealEditItems .meal-edit-row')).length === 3 &&
      (await page.inputValue('#mealEditItems .meal-edit-row:nth-child(2) .ing-amount')) === '6 oz' && !(await visible(page, 'mealEditTotalField')));
    check('with the total as their sum', /Total of 3 ingredients\s*640 calories/.test(await page.textContent('#mealEditSum')), await page.textContent('#mealEditSum'));
    await page.fill('#mealEditItems .meal-edit-row:nth-child(1) .ing-cal', '250');
    check('change rice to 250: the total updates as you type', /680 calories/.test(await page.textContent('#mealEditSum')));
    await page.click('#mealEditAdd');
    check('Add ingredient: a new empty row, ready to type', (await page.$$('#mealEditItems .meal-edit-row')).length === 4 &&
      await page.evaluate(() => document.activeElement === document.querySelectorAll('#mealEditItems .ing-name')[3]));
    check('...not counted until something is typed in it', /Total of 3 ingredients\s*680 calories/.test(await page.textContent('#mealEditSum')), await page.textContent('#mealEditSum'));
    check('each calories box says "cal"', await page.isVisible('#mealEditItems .meal-edit-row:nth-child(4) .ing-unit') &&
      (await page.textContent('#mealEditItems .meal-edit-row:nth-child(4) .ing-unit')) === 'cal');
    await page.fill('#mealEditItems .meal-edit-row:nth-child(4) .ing-name', 'Toasted sesame seeds');
    await page.fill('#mealEditItems .meal-edit-row:nth-child(4) .ing-amount', '1 tsp');
    await page.fill('#mealEditItems .meal-edit-row:nth-child(4) .ing-cal', '15');
    await page.click('#mealEditItems [data-del="2"]');
    check('remove the sauce: 3 left, total 545', (await page.$$('#mealEditItems .meal-edit-row')).length === 3 && /545 calories/.test(await page.textContent('#mealEditSum')) &&
      (await page.inputValue('#mealEditItems .meal-edit-row:nth-child(3) .ing-name')) === 'Toasted sesame seeds');
    await page.fill('#mealEditName', 'Chicken rice bowl');
    await shot(page, '09-phone-edit');
    await page.fill('#mealEditItems .meal-edit-row:nth-child(2) .ing-name', '');
    await page.click('#mealEditSave');
    check('an ingredient with no name is caught before saving', /Ingredient 2 needs a name/.test(await page.textContent('#mealDetailStatus')) && await visible(page, 'mealEdit'));
    await shot(page, '10-phone-edit-error');
    await page.fill('#mealEditItems .meal-edit-row:nth-child(2) .ing-name', 'Grilled chicken breast');
    await page.click('#mealEditSave');
    await page.waitForFunction(() => /You set this/.test(document.getElementById('mealDetailCalories').textContent));
    const savedRows = await page.$$eval('#mealDetailItems li', (els) => els.map((e) => e.textContent));
    check('Save: back to the meal, with the new name, ingredients (a changed one says "you set this") and total', (await page.textContent('#mealDetailTitle')) === 'Chicken rice bowl' &&
      /545/.test(await page.textContent('#mealDetailCalories')) && savedRows.length === 5 && /Toasted sesame seeds1 tspyou set this15/.test(savedRows[3]) && savedRows[4] === 'Total545', savedRows);
    db = new DatabaseSync(path.join(DATA, 'workout.db'), { readOnly: true });
    const saved = db.prepare('SELECT calories, items, title FROM meals WHERE id = ?').get(row.id);
    db.close();
    check('the Mac saved them, and its total is their sum', saved.calories === 545 && JSON.parse(saved.items).reduce((t, it) => t + it.calories, 0) === 545 &&
      JSON.parse(saved.items)[2].amount === '1 tsp' && saved.title === 'Chicken rice bowl', saved);
    check('the Meals card and day total follow', /545 calories/.test(await page.textContent(`${card} .meal-tile`)) &&
      (await page.textContent(`${card} [data-meals-total]`)).startsWith('545calories eaten'));
    await shot(page, '11-phone-saved');
    await page.click('#mealDetailEdit');
    await page.fill('#mealEditItems .meal-edit-row:nth-child(1) .ing-cal', '999');
    await page.click('#mealEditCancel');
    check('Cancel leaves it as it was', /545/.test(await page.textContent('#mealDetailCalories')) && !(await visible(page, 'mealEdit')));
    await page.click('#closeMealDetail');

    await page.click(`${card} [data-meal-id="${row.id}"]`);
    await page.click('#mealDetailEdit');
    const dates = await page.evaluate(() => [todayStr(), shiftDay(todayStr(), -1)]);
    check('edit starts on the meal date and hides Analyze again, Delete meal and Close',
      await page.inputValue('#mealEditDate') === dates[0] &&
      !(await visible(page, 'mealDetailAgain')) && !(await visible(page, 'mealDetailDelete')) && !(await visible(page, 'closeMealDetail')));
    await page.fill('#mealEditDate', dates[1]);
    await page.click('#mealEditCancel');
    check('cancel keeps the original date and restores the detail buttons',
      /Today/.test(await page.textContent('#mealDetailWhen')) && await visible(page, 'mealDetailAgain') &&
      await visible(page, 'mealDetailDelete') && await visible(page, 'closeMealDetail'));
    await page.click('#mealDetailEdit');
    await page.fill('#mealEditDate', dates[1]);
    await page.click('#mealEditSave');
    await page.waitForFunction(() => /Yesterday/.test(document.getElementById('mealDetailWhen').textContent));
    check('moving the meal keeps its local time on the new date', await page.evaluate(([id, yesterday, original]) => {
      const moved = new Date(MEALS.list.find(m => m.id === id).eatenAt);
      return dateToLocalString(moved) === yesterday && mealTime(moved) === mealTime(original);
    }, [row.id, dates[1], row.eaten_at]));
    await page.click('#closeMealDetail');
    check('changing only the date removes the meal from today', !(await page.locator(`${card} [data-meal-id="${row.id}"]`).count()));
    await page.click(`${card} [data-meals-prev]`);
    await page.click(`${card} [data-meal-id="${row.id}"]`);
    await page.click('#mealDetailEdit');
    await page.fill('#mealEditDate', dates[0]);
    await page.click('#mealEditSave');
    await page.waitForFunction(() => /Today/.test(document.getElementById('mealDetailWhen').textContent));
    await page.click('#closeMealDetail');
    await page.click(`${card} [data-meals-next]`);

    // ---- older meals (one photo, no "amount", or no ingredients at all) and a photo Claude couldn't read
    const raw = new DatabaseSync(path.join(DATA, 'workout.db'));
    const twoDaysAgo = await page.evaluate(() => shiftDay(todayStr(), -2));
    fs.writeFileSync(path.join(DATA, 'meals', row.uid, 'bbbbbbbbbbbbbbbbbbbbbbbb.jpg'), fs.readFileSync(photoFile));
    fs.writeFileSync(path.join(DATA, 'meals', row.uid, 'cccccccccccccccccccccccc.jpg'), fs.readFileSync(photoFile));
    fs.writeFileSync(path.join(DATA, 'meals', row.uid, 'dddddddddddddddddddddddd.jpg'), fs.readFileSync(photoFile));
    const ins = raw.prepare(`INSERT INTO meals (id, uid, date, eaten_at, created_at, note, status, is_food, title, calories, items, confidence, comment, calories_edited, error)
      VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    ins.run('bbbbbbbbbbbbbbbbbbbbbbbb', row.uid, twoDaysAgo, twoDaysAgo + 'T19:00:00.000Z', '2026-11-29T19:00:00.000Z', 'done', 1, 'Bean burrito', 723,
      '[{"name":"Burrito","portion":"1 large","calories":723}]', 'high', 'Older answer.', 0, null);
    ins.run('cccccccccccccccccccccccc', row.uid, twoDaysAgo, twoDaysAgo + 'T20:00:00.000Z', '2026-11-29T20:00:00.000Z', 'done', 1, 'Meal', 300, '[]', null, null, 1, null);
    ins.run('dddddddddddddddddddddddd', row.uid, twoDaysAgo, twoDaysAgo + 'T21:00:00.000Z', '2026-11-29T21:00:00.000Z', 'failed', null, null, null, null, null, null, 0, 'The photo is too dark to see the food.');
    raw.close();
    await page.evaluate(() => loadMeals());
    await page.waitForFunction(() => MEALS.list.length === 4);
    await page.click(`${card} [data-meals-prev]`); await page.click(`${card} [data-meals-prev]`);
    check('older meals show on their day, without a photo count', (await page.$$(`${card} .meal-tile`)).length === 3 && !/photos/.test(await page.textContent(`${card} [data-meals-grid]`)));
    await page.click(`${card} [data-meal-id="bbbbbbbbbbbbbbbbbbbbbbbb"]`);
    const oldRows = await page.$$eval('#mealDetailItems li', (els) => els.map((e) => e.textContent));
    check('an older meal opens: one photo (no strip), its item with its amount', !(await page.isVisible('#mealDetailThumbs')) && /723/.test(await page.textContent('#mealDetailCalories')) &&
      oldRows.length === 2 && /Burrito1 large723/.test(oldRows[1]) && await page.evaluate(() => new Promise((ok) => { const i = document.getElementById('mealDetailPhoto'); const d = () => ok(i.naturalWidth > 0); if (i.complete && i.naturalWidth) d(); else i.onload = d; })), oldRows);
    await shot(page, '12-phone-older-meal');
    await page.click('#closeMealDetail');
    await page.click(`${card} [data-meal-id="cccccccccccccccccccccccc"]`);
    await page.click('#mealDetailEdit');
    check('an older meal with only a total: Edit shows the total to type, and "Add ingredient"', (await page.$$('#mealDetailItems li')).length === 0 &&
      await visible(page, 'mealEditTotalField') && (await page.inputValue('#mealEditTotal')) === '300' && /No ingredients listed/.test(await page.textContent('#mealEditItems')));
    await shot(page, '13-phone-edit-total-only');
    await page.fill('#mealEditTotal', '350');
    await page.click('#mealEditSave');
    await page.waitForFunction(() => /350/.test(document.getElementById('mealDetailCalories').textContent));
    check('typing a total there still works', true);
    await page.click('#closeMealDetail');
    await page.click(`${card} [data-meal-id="dddddddddddddddddddddddd"]`);
    check('a photo Claude couldn\'t read opens ready to type the calories, with read actions hidden', await visible(page, 'mealEdit') && await visible(page, 'mealEditTotalField') &&
      /too dark/.test(await page.textContent('#mealDetailCalories')) && !(await page.isVisible('#mealDetailAgain')) && !(await page.isVisible('#closeMealDetail')));
    await shot(page, '14-phone-failed');
    await page.click('#mealEditAdd');
    await page.fill('#mealEditItems .meal-edit-row:nth-child(1) .ing-name', 'Cheese pizza');
    await page.fill('#mealEditItems .meal-edit-row:nth-child(1) .ing-amount', '2 slices');
    await page.fill('#mealEditItems .meal-edit-row:nth-child(1) .ing-cal', '570');
    await page.click('#mealEditSave');
    await page.waitForFunction(() => /570/.test(document.getElementById('mealDetailCalories').textContent));
    check('...or list the ingredients yourself: it counts, total = their sum', (await page.textContent('#mealDetailTitle')) === 'Meal' &&
      /Cheese pizza2 slicesyou set this570/.test(await page.textContent('#mealDetailItems')));
    await page.click('#closeMealDetail');
    await page.click(`${card} [data-meals-next]`); await page.click(`${card} [data-meals-next]`);

    // ---- saved foods still count and show under the photos
    await page.evaluate(() => { foodDataByDate[todayStr()] = { tacos: { name: 'Tacos', calories: 300, quantity: 2, totalCalories: 600 } }; updateCharts(); });
    check('saved foods show as "Also logged" and add to the total', /Tacos × 2/.test(await page.textContent(`${card} [data-meals-other]`)) && /1,145/.test(await page.textContent(`${card} [data-meals-total]`)));

    const savedActivity = await page.evaluate(() => {
      const day = todayStr(), previous = activityByDate[day];
      activityByDate[day] = 2000;
      updateCharts();
      return previous ?? null;
    });
    check('logged day shows a deficit and a green-card state', /under maintenance/.test(await page.textContent(`${card} .meals-balance`)) &&
      await page.getAttribute(card, 'data-meals-balance') === 'under');
    const savedBmr = await page.evaluate(() => {
      const day = todayStr(), previous = basalByDate[day];
      activityByDate[day] = 0;
      basalByDate[day] = 1000;
      renderMeals();
      return previous ?? null;
    });
    check('calorie balance updates when only calories burned change', /145 calories over maintenance/.test(await page.textContent(`${card} .meals-balance`)) &&
      await page.getAttribute(card, 'data-meals-balance') === 'over');
    await page.evaluate(([activity, maintenance]) => {
      const day = todayStr();
      if (activity === null) delete activityByDate[day]; else activityByDate[day] = activity;
      if (maintenance === null) delete basalByDate[day]; else basalByDate[day] = maintenance;
      renderMeals();
    }, [savedActivity, savedBmr]);

    // ---- other days
    await page.click(`${card} [data-meals-prev]`);
    check('previous day', (await page.textContent(`${card} [data-meals-day]`)) === 'Yesterday' && /No meal photos on this day/.test(await page.textContent(`${card} [data-meals-grid]`)));
    await page.click(`${card} [data-meals-next]`);
    check('back to today; no going past it', (await page.textContent(`${card} [data-meals-day]`)) === 'Today' && await page.isDisabled(`${card} [data-meals-next]`));

    // ---- after a reload it's all still there
    await page.reload();
    await waitApp(page);
    await page.waitForFunction(() => MEALS.list.length === 4);
    await nutritionTab(page);
    check('after a reload the meal is still there, with its 3 photos', /545 calories/.test(await page.textContent(`${card} .meal-tile`)) && /3 photos/.test(await page.textContent(`${card} .meal-tile`)));

    // ---- delete
    await page.click(`${card} .meal-tile`);
    await page.click('#mealDetailDelete');
    await page.waitForSelector('#mealDetailModal.hidden', { state: 'attached' });
    check('delete a meal: all its photos go with it', (await page.$$(`${card} .meal-tile`)).length === 0 && mealFiles.every((f) => !fs.existsSync(f)));

    // ---- "Log a saved food instead" still reaches the old menu
    await page.click(`${card} [data-meals-log]`);
    await page.click('#logMealSavedFood');
    check('"Log a saved food instead" opens the saved-foods menu', await visible(page, 'mobileFoodModal') && !(await visible(page, 'logMealModal')));
    await page.click('#closeMobileFoodMenu');
    check('nothing outside the Mac was contacted', page.__outside.length === 0, page.__outside);
    check('no page errors (phone)', page.__errors.length === 0, page.__errors);
    await ctx.close();

    // ---- desktop
    ({ ctx, page } = await open({ width: 1280, height: 900 }, false));
    await signIn(page);
    await waitApp(page);
    await page.waitForFunction(() => MEALS.enabled === true, null, { timeout: 10000 });
    const desk = '.desktop-container [data-meals-card]';
    check('desktop: the Meals card shows with its Log food; the My Foods card is gone', await page.isVisible(desk) &&
      (await page.textContent(`${desk} [data-meals-log]`)) === 'Log food' && !(await page.$('#desktopFoodChart')) && !(await page.$('#desktopShowFoods')));
    await page.click(`${desk} [data-meals-log]`);
    await shot(page, '20-desktop-log-food');
    await page.setInputFiles('#logMealUpload', [{ name: 'lunch.png', mimeType: 'image/png', buffer: makePng(800, 800) }, { name: 'menu.png', mimeType: 'image/png', buffer: makePng(700, 1000, 2) }]);
    await page.waitForSelector('#logMealReview:not(.hidden)');
    await page.waitForFunction(() => mealsPending && mealsPending.length === 2 && !document.getElementById('logMealSubmit').disabled);
    await shot(page, '21-desktop-review');
    await page.click('#logMealSubmit');
    await page.waitForFunction((c) => /640 calories/.test((document.querySelector(c + ' .meal-tile') || {}).textContent || ''), desk, { timeout: 15000 });
    check('desktop: log 2 photos and see the calories', /2 photos/.test(await page.textContent(`${desk} .meal-tile`)));
    await page.locator(desk).scrollIntoViewIfNeeded();
    await shot(page, '22-desktop-meals-card');
    await page.click(`${desk} .meal-tile`);
    await page.waitForSelector('#mealDetailModal:not(.hidden)');
    check('desktop: the meal shows both photos and its ingredients', (await page.$$('#mealDetailThumbs .meal-thumb')).length === 2 && (await page.$$('#mealDetailItems li')).length === 5);
    await shot(page, '23-desktop-detail');
    await page.click('#mealDetailEdit');
    await page.click('#mealEditAdd');
    await shot(page, '24-desktop-edit');
    await page.click('#mealEditCancel');
    await page.click('#closeMealDetail');
    check('no page errors (desktop)', page.__errors.length === 0, page.__errors);
    await ctx.close();

    // ---- other accounts on the Mac keep the old saved-foods menu
    await api('auth/signup', { email: 'guest@example.com', password: 'guestpass1' });
    ({ ctx, page } = await open({ width: 390, height: 844 }, true));
    await page.goto(ORIGIN);
    await page.waitForFunction(() => !document.getElementById('authModal').classList.contains('hidden'), null, { timeout: 15000 });
    await page.fill('#loginEmail', 'guest@example.com'); await page.fill('#loginPassword', 'guestpass1'); await page.click('#loginBtn');
    await page.waitForFunction(() => !document.getElementById('profileModal').classList.contains('hidden'), null, { timeout: 15000 });
    await page.fill('#setupAge', '40'); await page.fill('#setupHeightFt', '6'); await page.fill('#setupHeightIn', '0'); await page.fill('#setupWeight', '190');
    await page.click('#saveProfileBtn');
    await waitApp(page);
    await page.waitForTimeout(800);
    await nutritionTab(page);
    check('another account: the card is "Food" (no meal photos), with no My Foods card', await page.isVisible(card) &&
      (await page.textContent(`${card} [data-meals-title]`)) === 'Food' && /Nothing logged yet today/.test(await page.textContent(card)) && !(await page.$('#mobileFoodChart')));
    await page.click(`${card} [data-meals-log]`);
    check('...and its Log food opens the saved-foods menu', await visible(page, 'mobileFoodModal') && !(await visible(page, 'logMealModal')));
    await page.evaluate(() => {
      hideMobileFoodMenu();
      customFoods.TestFood = { name: 'TestFood', calories: 120 };
      updateFoodMenu();
    });
    await page.click(`${card} [data-meals-prev]`);
    await page.click(`${card} [data-meals-log]`);
    await page.click('#mobileOpenCustom_TestFood');
    const yesterday = await page.evaluate(() => shiftDay(todayStr(), -1));
    check('saved foods also default to the day viewed', await page.inputValue('#logFoodDate') === yesterday);
    await page.click('#logFoodSubmit');
    check('saved food calories go to yesterday', await page.evaluate(day =>
      foodDataByDate[day]?.testfood?.totalCalories === 120 && !foodDataByDate[todayStr()]?.testfood, yesterday));
    check('no page errors (other account)', page.__errors.length === 0, page.__errors);
    await ctx.close();
  } catch (e) {
    console.error(e);
    fails.push('crashed');
  } finally {
    await browser.close();
    server.close();
    fs.rmSync(DATA, { recursive: true, force: true });
    console.log(fails.length ? `\n${fails.length} FAILED: ${fails.join('; ')}` : '\nAll meal photo checks passed.');
    process.exit(fails.length ? 1 : 0);
  }
})();
