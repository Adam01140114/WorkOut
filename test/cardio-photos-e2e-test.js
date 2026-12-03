// Photos on cardio log entries, in headless Chrome, through the Mac's own server (as on the Tailscale link):
// the photo row in a cardio screen (add several, remove one, closing without logging deletes them), Log Calories
// keeping the photos and the time with the entry, a photo still saving when Log is pressed, the Cardio Log card
// (tiles, day arrows, "Also added"), one entry (big photo, strip, details, add and remove photos later, an old
// day-total entry), reload keeps everything, the copy without the Mac (no photo controls), and the desktop layout.
// Nothing goes to Google or Firebase. Uses a throwaway data folder and a throwaway account.
// Run: node test/cardio-photos-e2e-test.js   (needs Google Chrome and playwright-core; SHOTS=dir saves screenshots)
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'workout-cardio-e2e-'));
process.env.DATA_DIR = DATA;
process.env.RATE_LIMIT_SCALE = '20';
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
  const r0 = await fetch(ORIGIN + 'api/auth/signup', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Workout-Client': '1' }, body: JSON.stringify({ email: 'runner@example.com', password: 'runnerpass1' }) });
  const uid = (await r0.json()).user.uid;
  const photoFiles = () => { try { return fs.readdirSync(path.join(DATA, 'cardio-photos', uid)).filter(f => !f.endsWith('-thumb.jpg')); } catch { return []; } };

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
    await page.fill('#loginEmail', 'runner@example.com');
    await page.fill('#loginPassword', 'runnerpass1');
    await page.click('#loginBtn');
  };
  const waitApp = async (page) => {
    await page.waitForFunction(() => !document.getElementById('appContent').classList.contains('hidden') && typeof userProfile !== 'undefined' && userProfile, null, { timeout: 15000 });
    await page.waitForTimeout(600);
    if (await visible(page, 'weightLoggingModal')) await page.click('#closeWeightModal');
  };
  const entries = (page, day) => page.evaluate((d) => ((workoutDataByDate[d || todayStr()] || {}).treadmill || {}).workouts || [], day);
  const saved = (page, field, n) => page.waitForFunction(([f, n]) => { const d = cardioDrafts[f]; return d && d.list.length === n && d.list.every(p => p.id && !p.saving); }, [field, n], { timeout: 10000 });
  const card = '#mobile-slide-1 [data-cardio-log-card]';
  const imgsLoaded = (page, sel) => page.$$eval(sel, (imgs) => imgs.length > 0 && imgs.every(i => i.complete && i.naturalWidth > 0));

  try {
    let { ctx, page } = await open({ width: 390, height: 844 }, true);
    await signIn(page);
    await page.waitForFunction(() => !document.getElementById('profileModal').classList.contains('hidden'), null, { timeout: 15000 });
    await page.fill('#setupAge', '30'); await page.fill('#setupHeightFt', '5'); await page.fill('#setupHeightIn', '10'); await page.fill('#setupWeight', '176');
    await page.click('#saveProfileBtn');
    await waitApp(page);

    // ---- the card, empty
    check('the Cardio Log card shows on the first tab, right under Calories Burnt', await page.isVisible(card) &&
      await page.evaluate(() => { const h = [...document.querySelectorAll('#mobile-slide-1 .m-card h2')].map(x => x.textContent); return h.indexOf('Cardio Log') === h.indexOf('Calories Burnt') + 1; }));
    check('empty day: says so', /No cardio logged yet today/.test(await page.textContent(`${card} [data-cardio-log-grid]`)));
    await shot(page, '01-phone-card-empty');

    // ---- the photo row in the treadmill screen
    await page.click('#mobileShowWorkouts');
    await page.click('#mobileOpenTreadmill');
    await page.waitForSelector('#mobileTreadmillModal:not(.hidden)');
    check('the treadmill screen has a photo row with Add photo', await visible(page, 'mobileTPhotos') && /Add photo/.test(await page.textContent('#mobileTPhotos')));
    check('Add photo takes several photos (the phone offers camera or library)', await page.$eval('#mobileTPhotos [data-cardio-add]', (i) => i.multiple && i.accept === 'image/*'));
    await page.setInputFiles('#mobileTPhotos [data-cardio-add]', [
      { name: 'screen.png', mimeType: 'image/png', buffer: makePng(2400, 1800, 0) },
      { name: 'me.png', mimeType: 'image/png', buffer: makePng(1200, 1600, 1) }]);
    await saved(page, 'mobileTPhotos', 2);
    check('both photos are saved on the Mac as soon as they are picked', photoFiles().length === 2 && (await page.$$('#mobileTPhotos .meal-pic img')).length === 2, photoFiles());
    await shot(page, '02-phone-treadmill-two-photos');
    await page.click('#mobileTPhotos [data-cardio-remove="1"]');
    await page.waitForTimeout(400);
    check('removing one deletes it from the Mac', photoFiles().length === 1 && (await page.$$('#mobileTPhotos .meal-pic img')).length === 1, photoFiles());
    const keepId = await page.evaluate(() => cardioDrafts.mobileTPhotos.list[0].id);

    // ---- Log Calories: the entry keeps its photo and its time
    await page.fill('#mobileTspeed', '3.5'); await page.fill('#mobileTgrade', '7.5'); await page.fill('#mobileTdur', '30');
    await page.click('#mobileTcalc');
    await page.waitForTimeout(300);
    let list = await entries(page);
    check('the logged entry has the photo and the time', list.length === 1 && JSON.stringify(list[0].photos) === JSON.stringify([keepId]) && !isNaN(Date.parse(list[0].at)), list);
    check('the photo row is empty again for the next workout', await page.evaluate(() => cardioDrafts.mobileTPhotos.list.length === 0));
    await page.waitForSelector('#mobileTreadmillModal.hidden', { state: 'attached', timeout: 5000 });
    await page.waitForTimeout(400);
    const tileImg = `${card} [data-cardio-entry="treadmill:0"] img`;
    check('the card shows the workout with its photo', await page.isVisible(`${card} [data-cardio-entry="treadmill:0"]`) &&
      (await page.getAttribute(tileImg, 'src')).includes(`api/cardio-photos/${keepId}?size=thumb`) && await imgsLoaded(page, tileImg));
    const total = await page.textContent(`${card} [data-cardio-log-total]`);
    check('with the day total and how many workouts', /calories from cardio/.test(total) && /1 workout · 1 photo/.test(total), total);
    const tileText = await page.textContent(`${card} [data-cardio-entry="treadmill:0"]`);
    check('the tile says the name, time, minutes and speed', /Treadmill/.test(tileText) && /30 min, 3\.5 mph/.test(tileText) && /\d:\d\d/.test(tileText), tileText);
    await page.evaluate(() => document.querySelector('#mobile-slide-1 [data-cardio-log-card]').scrollIntoView({ block: 'start' }));
    await shot(page, '03-phone-card-one-entry');

    // ---- one entry: details, add more photos, choose one, remove one
    await page.click(`${card} [data-cardio-entry="treadmill:0"]`);
    await page.waitForSelector('#cardioEntryModal:not(.hidden)');
    await page.waitForFunction(() => { const i = document.getElementById('cardioEntryPhoto'); return i.complete && i.naturalWidth > 0; }, null, { timeout: 5000 }).catch(() => {});
    check('the entry opens with its photo, full size', await visible(page, 'cardioEntryPhoto') && await imgsLoaded(page, '#cardioEntryPhoto') &&
      await page.$eval('#cardioEntryPhoto', (i) => i.naturalWidth === 1568 && i.src.includes('api/cardio-photos/') && !i.src.includes('size=thumb')));
    const facts = await page.textContent('#cardioEntryFacts');
    check('and its details', /Duration30 min/.test(facts) && /Speed3\.5 mph/.test(facts) && /Incline7\.5%/.test(facts) && /Your weight176 lb/.test(facts), facts);
    await page.setInputFiles('#cardioEntryAddFile', [{ name: 'trail.png', mimeType: 'image/png', buffer: makePng(1600, 1200, 2) }]);
    await page.waitForFunction(() => ((workoutDataByDate[todayStr()].treadmill.workouts[0].photos) || []).length === 2, null, { timeout: 10000 });
    await page.waitForTimeout(300);
    check('a photo added later joins the entry and shows', photoFiles().length === 2 && await visible(page, 'cardioEntryThumbs') && (await page.$$('#cardioEntryThumbs .meal-thumb')).length === 2
      && (await page.getAttribute('#cardioEntryThumbs [data-photo-n="2"]', 'aria-current')) === 'true');
    await shot(page, '04-phone-entry-two-photos');
    await page.click('#cardioEntryThumbs [data-photo-n="1"]');
    check('tapping a thumbnail shows that photo', (await page.getAttribute('#cardioEntryPhoto', 'src')).includes(keepId));
    await page.click('#cardioEntryRemove');
    await page.waitForTimeout(400);
    list = await entries(page);
    check('Remove takes it off the entry and the Mac', list[0].photos.length === 1 && !list[0].photos.includes(keepId) && photoFiles().length === 1, { list, files: photoFiles() });
    await page.click('#closeCardioEntry');

    // ---- reload: still there
    await page.waitForTimeout(800);
    await page.reload();
    await waitApp(page);
    list = await entries(page);
    check('after a reload the entry still has its photo', list.length === 1 && list[0].photos.length === 1 && await imgsLoaded(page, tileImg));

    // ---- closing a screen without logging deletes its photos
    await page.click('#mobileShowWorkouts');
    await page.click('#mobileOpenStairs');
    await page.waitForSelector('#mobileStairsModal:not(.hidden)');
    await page.setInputFiles('#mobileSPhotos [data-cardio-add]', [{ name: 'stairs.png', mimeType: 'image/png', buffer: makePng(800, 800, 1) }]);
    await saved(page, 'mobileSPhotos', 1);
    check('(the stairs photo was saved)', photoFiles().length === 2);
    await page.click('#closeMobileStairs');
    await page.waitForTimeout(500);
    check('Close without logging deletes it from the Mac', photoFiles().length === 1 && await page.evaluate(() => cardioDrafts.mobileSPhotos.list.length === 0), photoFiles());

    // ---- Log pressed while a photo is still saving: it joins the entry when it's saved
    await page.route('**/api/cardio-photos', async (route) => { await new Promise(r => setTimeout(r, 1500)); route.continue(); });
    await page.click('#mobileShowWorkouts');
    await page.click('#mobileOpenTreadmill');
    await page.waitForSelector('#mobileTreadmillModal:not(.hidden)');
    await page.setInputFiles('#mobileTPhotos [data-cardio-add]', [{ name: 'slow.png', mimeType: 'image/png', buffer: makePng(1000, 1000, 2) }]);
    await page.waitForFunction(() => cardioDrafts.mobileTPhotos.list.length === 1 && cardioDrafts.mobileTPhotos.list[0].saving, null, { timeout: 8000 });
    await page.fill('#mobileTspeed', '3'); await page.fill('#mobileTgrade', '5'); await page.fill('#mobileTdur', '20');
    await page.click('#mobileTcalc');
    await page.waitForFunction(() => { const w = workoutDataByDate[todayStr()].treadmill.workouts; return w.length === 2 && (w[1].photos || []).length === 1; }, null, { timeout: 10000 });
    await page.unroute('**/api/cardio-photos');
    check('a photo still saving when Log was pressed joins that entry', photoFiles().length === 2);
    await page.waitForTimeout(2200);
    await page.waitForFunction(() => { const card = document.querySelector('#mobile-slide-1 [data-cardio-log-card]'); return card.querySelectorAll('[data-cardio-entry]').length === 2; }, null, { timeout: 5000 });
    check('the card shows both workouts, oldest first', /2 workouts · 2 photos/.test(await page.textContent(`${card} [data-cardio-log-total]`)) &&
      JSON.stringify(await page.$$eval(`${card} [data-cardio-entry]`, (els) => els.map(e => e.dataset.cardioEntry))) === '["treadmill:0","treadmill:1"]');

    // ---- "Add calories" and an old day that only has a total
    await page.evaluate(() => {
      const y = shiftDay(todayStr(), -1);
      workoutDataByDate[y] = { treadmill: { w: 180, s: 3, g: 10, m: 45, calories: 410 } };
      activityByDate[y] = 410 + 150;
      saveUserData(); updateCharts();
    });
    await page.click(`${card} [data-cardio-log-prev]`);
    check('the day arrows go to yesterday', (await page.textContent(`${card} [data-cardio-log-day]`)) === 'Yesterday');
    check('an old day with only a total shows it as one workout, with its details', await page.isVisible(`${card} [data-cardio-entry="treadmill:-1"]`) &&
      /45 min, 3 mph/.test(await page.textContent(`${card} [data-cardio-entry="treadmill:-1"]`)));
    const pill = await page.$eval(`${card} [data-cardio-entry="treadmill:-1"]`, (t) => { const a = t.querySelector('.cardio-tile-add').getBoundingClientRect(), i = t.querySelector('.meal-info').getBoundingClientRect(); return { a: Math.round(a.bottom), i: Math.round(i.top) }; });
    check('its "+ Photo" pill sits on the picture, not over the text', pill.a <= pill.i, pill);
    check('calories added by hand show under "Also added"', /Also added/.test(await page.textContent(`${card} [data-cardio-log-other]`)) && /150 calories/.test(await page.textContent(`${card} [data-cardio-log-other]`)));
    await page.evaluate(() => document.querySelector('#mobile-slide-1 [data-cardio-log-card]').scrollIntoView({ block: 'start' }));
    await shot(page, '05-phone-card-yesterday');
    await page.click(`${card} [data-cardio-entry="treadmill:-1"]`);
    await page.waitForSelector('#cardioEntryModal:not(.hidden)');
    check('opening it: no photos yet, with Add photo', await visible(page, 'cardioEntryEmpty') && !(await visible(page, 'cardioEntryPhoto')) && /Add photo/.test(await page.textContent('#cardioEntryAdd')) && !(await visible(page, 'cardioEntryRemove')));
    await shot(page, '06-phone-entry-no-photo');
    await page.setInputFiles('#cardioEntryAddFile', [{ name: 'old.png', mimeType: 'image/png', buffer: makePng(900, 1200, 0) }]);
    await page.waitForFunction(() => { const t = workoutDataByDate[shiftDay(todayStr(), -1)].treadmill; return Array.isArray(t.workouts) && (t.workouts[0].photos || []).length === 1; }, null, { timeout: 10000 });
    const old = await page.evaluate(() => workoutDataByDate[shiftDay(todayStr(), -1)].treadmill);
    check('adding a photo turns it into a real entry, totals unchanged', old.calories === 410 && old.workouts.length === 1 && old.workouts[0].calories === 410 && old.workouts[0].m === 45, old);
    check('and the open entry follows it', await page.evaluate(() => cardioLog.open && cardioLog.open.index === 0) && await visible(page, 'cardioEntryPhoto'));
    await page.click('#closeCardioEntry');
    await page.waitForTimeout(300);
    check('the next-day arrow stops at today', await page.$eval(`${card} [data-cardio-log-next]`, b => !b.disabled) && (await page.click(`${card} [data-cardio-log-next]`), true) &&
      await page.$eval(`${card} [data-cardio-log-next]`, b => b.disabled));

    // ---- the copy without the Mac (GitHub Pages): no photo controls anywhere
    await page.evaluate(() => { window.__api = mealsApi; mealsApi = null; renderCardioPhotoFields(); cardioLog.renderKey = ''; renderCardioLog(); });
    check('without the Mac: no photo rows, no photo badges, entries still listed', !(await visible(page, 'mobileTPhotos')) &&
      !(await page.$(`${card} .cardio-tile-add`)) && !(await page.$(`${card} .cardio-tile-pic:not(.no-photo)`)) && (await page.$$(`${card} [data-cardio-entry]`)).length === 2);
    await page.click(`${card} [data-cardio-entry="treadmill:0"]`);
    check('and an entry opens without photo buttons', !(await visible(page, 'cardioEntryActions')) && !(await visible(page, 'cardioEntryEmpty')));
    await page.click('#closeCardioEntry');
    await page.evaluate(() => { mealsApi = window.__api; renderCardioPhotoFields(); cardioLog.renderKey = ''; renderCardioLog(); });

    check('phone: no page errors', page.__errors.length === 0, page.__errors);
    check('phone: nothing went to Google or Firebase', page.__outside.length === 0, page.__outside);
    await ctx.close();

    // ---- desktop
    ({ ctx, page } = await open({ width: 1280, height: 900 }, false));
    await signIn(page);
    await waitApp(page);
    const dcard = '.desktop-container [data-cardio-log-card]';
    check('desktop: the Cardio Log card shows today\'s two workouts with photos', await page.isVisible(dcard) && (await page.$$(`${dcard} [data-cardio-entry]`)).length === 2 &&
      await imgsLoaded(page, `${dcard} .cardio-tile-pic img`));
    await page.evaluate(() => document.querySelector('.desktop-container [data-cardio-log-card]').scrollIntoView({ block: 'start' }));
    await shot(page, '07-desktop-card');
    await page.click('#showWorkouts');
    await page.click('#openTreadmill');
    check('desktop: the treadmill section has the photo row', await visible(page, 'tPhotos'));
    await page.setInputFiles('#tPhotos [data-cardio-add]', [{ name: 'd.png', mimeType: 'image/png', buffer: makePng(1000, 800, 1) }]);
    await saved(page, 'tPhotos', 1);
    const removeBox = await page.$eval('#tPhotos .meal-pic-remove', (b) => { const r = b.getBoundingClientRect(), p = b.parentElement.getBoundingClientRect(); return { inside: r.right <= p.right + 1 && r.top >= p.top - 1, w: Math.round(r.width) }; });
    check('desktop: the remove button sits in the photo\'s corner', removeBox.inside && removeBox.w === 36, removeBox);
    await page.evaluate(() => document.getElementById('treadmillSection').scrollIntoView({ block: 'start' }));
    await shot(page, '08-desktop-treadmill-photo');
    await page.click('#backFromTreadmill');
    await page.waitForTimeout(500);
    check('desktop: Back without logging deletes the photo', photoFiles().length === 3, photoFiles());
    check('desktop: no page errors', page.__errors.length === 0, page.__errors);
    await ctx.close();
  } catch (e) {
    console.error(e);
    fails.push('crashed');
  } finally {
    await browser.close();
    server.close();
    fs.rmSync(DATA, { recursive: true, force: true });
    console.log(fails.length ? `\n${fails.length} FAILED: ${fails.join('; ')}` : '\nAll cardio photo browser checks passed.');
    process.exit(fails.length ? 1 : 0);
  }
})();
