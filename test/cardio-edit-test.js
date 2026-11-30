// Headless check of editing cardio workouts (Firebase replaced by a stub; no real accounts or data).
//   - every cardio tile (phone and desktop) has an edit button; the tile itself still opens its calculator
//   - rename + upload a photo: tile, calculator title and icon change; saved as cardioCustom; photo saved as its own document
//   - names keep the title's wording ("Morning Walk Calories"), "$&" stays literal, empty/duplicate names refused
//   - Restore original: default name and emoji come back, the uploaded photo document is deleted
//   - a saved rename shows on load; the dialog is centered and above "Choose a Workout"
//   - desktop: Show Workouts opens the cardio menu (it once toggled the lifting grid, which shared its id)
// Run: node test/cardio-edit-test.js   (needs Google Chrome and playwright-core; set PLAYWRIGHT_CORE if needed)
const path = require('path');
const zlib = require('zlib');
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PAGE = 'file://' + path.join(__dirname, '..', 'index.html');

function makePng(w, h) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw[y * (w * 3 + 1) + 1 + x * 3 + 1] = 200;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

// Saved data already has Hiking renamed to "Trail Walk".
const STUB = `
(() => {
  const x = new Date(), today = x.getFullYear() + '-' + String(x.getMonth() + 1).padStart(2, '0') + '-' + String(x.getDate()).padStart(2, '0');
  const progress = { weightByDate: { [today]: 176 }, workoutTypes: {}, cardioCustom: { hiking: { name: 'Trail Walk' } } };
  window.__db = { progress: null, images: {}, deleted: [] };
  const user = { uid: 'u1', email: 'tester@example.com' };
  const auth = { onAuthStateChanged(cb) { setTimeout(() => cb(user), 10); return () => {}; }, signOut: () => Promise.resolve(),
    signInWithEmailAndPassword: () => Promise.resolve({ user }), currentUser: user };
  const docRef = (p) => ({
    collection: (n) => colRef(p + '/' + n),
    get: () => Promise.resolve(p.endsWith('/progress/data') ? { exists: true, data: () => JSON.parse(JSON.stringify(progress)) }
      : { exists: true, data: () => ({ age: 30, heightFt: 5, heightIn: 10, weight: 176, bmr: 1820 }) }),
    set: (d) => { if (p.endsWith('/progress/data')) window.__db.progress = JSON.parse(JSON.stringify(d));
                  else if (p.includes('/images/')) window.__db.images[p.split('/').pop()] = d; return Promise.resolve(); },
    update: () => Promise.resolve(),
    delete: () => { if (p.includes('/images/')) { const id = p.split('/').pop(); delete window.__db.images[id]; window.__db.deleted.push(id); } return Promise.resolve(); },
  });
  const colRef = (p) => ({ doc: (id) => docRef(p + '/' + id),
    get: () => Promise.resolve({ forEach(fn) { if (p.endsWith('/images')) Object.entries(window.__db.images).forEach(([id, d]) => fn({ id, data: () => d })); } }) });
  window.firebase = { initializeApp() {}, auth: () => auth, firestore: () => ({ collection: (n) => colRef(n) }) };
})();`;

(async () => {
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  const fails = [];
  const check = (name, ok, detail) => { if (!ok) fails.push(name); console.log(`${ok ? 'pass' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : '\n      ' + JSON.stringify(detail)}`); };
  const open = async (width, height) => {
    const ctx = await browser.newContext({ viewport: { width, height }, isMobile: width < 768, hasTouch: width < 768 });
    const page = await ctx.newPage();
    page.__errors = [];
    page.on('pageerror', (e) => page.__errors.push(e.message));
    page.on('dialog', (d) => d.accept());
    await page.route(/gstatic\.com\/firebasejs\//, (r) => r.fulfill({ contentType: 'text/javascript', body: /firebase-app-compat\.js/.test(r.request().url()) ? STUB : '' }));
    await page.goto(PAGE, { waitUntil: 'load' });
    await page.waitForFunction(() => typeof cardioCustom !== 'undefined' && cardioCustom.hiking, null, { timeout: 15000 });
    await page.waitForTimeout(300);
    return { ctx, page };
  };
  const tileName = (page, id) => page.evaluate((id) => document.querySelector('#' + id + ' .tile-name').textContent, id);
  const visible = (page, id) => page.evaluate((id) => !document.getElementById(id).classList.contains('hidden'), id);
  try {
    // ---------------- phone ----------------
    const { ctx, page } = await open(390, 844);
    await page.evaluate(() => showMobileWorkoutMenu());
    await page.waitForTimeout(300);
    const tiles = ['mobileOpenTreadmill', 'mobileOpenStairs', 'mobileOpenHiking', 'mobileOpenMountainBiking', 'mobileOpenElliptical'];
    const pencils = await page.evaluate((ids) => ids.map(id => !!document.querySelector('#' + id + ' .edit-btn')), tiles);
    check('every cardio tile has an edit button', pencils.every(Boolean), pencils);
    check('a saved rename shows on load (Trail Walk)', (await tileName(page, 'mobileOpenHiking')) === 'Trail Walk');
    check('...and in its calculator title', (await page.textContent('#mobileHikingModal .modal-title')) === 'Trail Walk Calories');

    // pencil opens the editor, not the calculator; it sits above "Choose a Workout", centered
    await page.click('#mobileOpenElliptical .edit-btn');
    await page.waitForTimeout(300);
    check('pencil opens Edit Cardio', await visible(page, 'cardioEditModal'));
    check('pencil does not open the calculator', !(await visible(page, 'mobileEllipticalModal')));
    check('name is filled in', (await page.inputValue('#cardioEditName')) === 'Elliptical');
    const pos = await page.evaluate(() => {
      const r = document.querySelector('#cardioEditModal .modal').getBoundingClientRect();
      const top = document.elementFromPoint(innerWidth / 2, r.top + r.height / 2);
      return { above: Math.round(r.top), below: Math.round(innerHeight - r.bottom), onTop: !!(top && top.closest('#cardioEditModal')) };
    });
    check('dialog is on top and centered', pos.onTop && Math.abs(pos.above - pos.below) <= 2, pos);

    // empty and duplicate names are refused
    await page.fill('#cardioEditName', '   ');
    await page.click('#cardioEditSave');
    check('empty name is refused', /enter a name/i.test(await page.textContent('#cardioEditResult')) && !(await page.evaluate(() => 'elliptical' in cardioCustom)));
    await page.fill('#cardioEditName', 'trail walk');
    await page.click('#cardioEditSave');
    check('a name another cardio uses is refused', /already has that name/i.test(await page.textContent('#cardioEditResult')));

    // rename + upload a photo
    await page.fill('#cardioEditName', 'Cross Trainer');
    await page.setInputFiles('#cardioEditImageFile', { name: 'me.png', mimeType: 'image/png', buffer: makePng(300, 200) });
    await page.waitForFunction(() => !!document.querySelector('#cardioEditImagePreview img'), null, { timeout: 5000 });
    check('photo shows in the preview and the dialog icon', await page.evaluate(() => !!document.querySelector('#cardioEditIcon img')));
    await page.click('#cardioEditSave');
    await page.waitForTimeout(400);
    const saved = await page.evaluate(() => window.__db.progress && window.__db.progress.cardioCustom);
    const ref = saved && saved.elliptical && saved.elliptical.imageUrl;
    check('saved as cardioCustom (name + uploaded photo)', saved && saved.elliptical.name === 'Cross Trainer' && /^img:img_/.test(ref || '') && saved.hiking.name === 'Trail Walk', saved);
    const imgId = ref ? ref.slice(4) : '';
    check('the photo is saved as its own document', await page.evaluate((id) => !!(window.__db.images[id] && /^data:image\/jpeg/.test(window.__db.images[id].dataUrl)), imgId));
    check('tile shows the new name and photo', (await tileName(page, 'mobileOpenElliptical')) === 'Cross Trainer' && await page.evaluate(() => !!document.querySelector('#mobileOpenElliptical img.menu-image')));
    await page.waitForTimeout(800);
    check('editor closes itself after saving', !(await visible(page, 'cardioEditModal')));
    check('"Choose a Workout" is still open', await visible(page, 'mobileWorkoutModal'));

    // tapping the tile still opens the calculator, now with the new name and picture
    await page.click('#mobileOpenElliptical .tile-name');
    await page.waitForTimeout(300);
    check('tile opens the calculator', await visible(page, 'mobileEllipticalModal'));
    check('calculator shows the new name and photo', (await page.textContent('#mobileEllipticalModal .modal-title')) === 'Cross Trainer' && await page.evaluate(() => !!document.querySelector('#mobileEllipticalModal .modal-icon img')));
    await page.click('#closeMobileElliptical');

    // a name with "$&" and the title wording around the name
    await page.evaluate(() => { showMobileWorkoutMenu(); showCardioEditModal('treadmill'); });
    await page.fill('#cardioEditName', 'Walk $& Run');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(200);
    check('title keeps its wording, "$&" stays literal', (await page.textContent('#mobileTreadmillModal .modal-title')) === 'Walk $& Run Calories' && (await tileName(page, 'mobileOpenTreadmill')) === 'Walk $& Run');
    await page.waitForTimeout(900);

    // Restore original
    await page.click('#mobileOpenElliptical .edit-btn');
    await page.waitForTimeout(200);
    check('Restore original is offered for an edited cardio', await page.isVisible('#cardioEditReset'));
    await page.click('#cardioEditReset');
    await page.waitForTimeout(400);
    const after = await page.evaluate((id) => ({ tile: document.querySelector('#mobileOpenElliptical .tile-name').textContent,
      emoji: document.querySelector('#mobileOpenElliptical .menu-emoji')?.textContent, saved: window.__db.progress.cardioCustom,
      deleted: window.__db.deleted.includes(id), title: document.querySelector('#mobileEllipticalModal .modal-title').textContent }), imgId);
    check('Restore original brings back the name and emoji', after.tile === 'Elliptical' && after.emoji === '🤸' && after.title === 'Elliptical' && !('elliptical' in after.saved), after);
    check('...and deletes the uploaded photo document', after.deleted);
    await page.click('#mobileOpenStairs .edit-btn');
    await page.waitForTimeout(200);
    check('Restore original is hidden for an unchanged cardio', !(await page.isVisible('#cardioEditReset')));
    await page.keyboard.press('Escape');
    check('Escape closes Edit Cardio', !(await visible(page, 'cardioEditModal')));
    check('phone: no page errors', page.__errors.length === 0, page.__errors);
    await ctx.close();

    // ---------------- desktop ----------------
    const d = await open(1280, 900);
    const dp = d.page;
    await dp.click('#showWorkouts');
    await dp.waitForTimeout(200);
    check('desktop: Show Workouts opens the cardio menu and leaves the lifting grid alone', await visible(dp, 'cardioMenu') && await visible(dp, 'workoutMenu'));
    check('desktop: tiles have edit buttons and show the saved name', await dp.evaluate(() => ['openTreadmill', 'openStairs', 'openMountainBiking', 'openElliptical'].every(id => document.querySelector('#' + id + ' .edit-btn'))) && (await dp.evaluate(() => document.querySelector('#openElliptical .tile-name').textContent)) === 'Elliptical');
    await dp.click('#openStairs .edit-btn');
    await dp.waitForTimeout(200);
    check('desktop: pencil opens Edit Cardio, not the calculator', await visible(dp, 'cardioEditModal') && !(await visible(dp, 'stairSection')));
    await dp.fill('#cardioEditName', 'Stair Climb');
    await dp.click('#cardioEditSave');
    await dp.waitForTimeout(1100);
    check('desktop: tile and calculator heading renamed', (await dp.evaluate(() => document.querySelector('#openStairs .tile-name').textContent)) === 'Stair Climb'
      && (await dp.textContent('#stairSection h2')) === 'Stair Climb Calories · MET Method');
    await dp.click('#openStairs .tile-name');
    await dp.waitForTimeout(200);
    check('desktop: tile still opens the calculator', await visible(dp, 'stairSection'));
    check('desktop: no page errors', dp.__errors.length === 0, dp.__errors);
    await d.ctx.close();
  } catch (e) {
    fails.push('crash'); console.log('FAIL  crashed: ' + (e && e.stack || e));
  } finally {
    await browser.close();
  }
  console.log(fails.length ? `${fails.length} failed` : 'all passed');
  process.exit(fails.length ? 1 : 0);
})();
