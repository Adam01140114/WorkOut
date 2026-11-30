// Headless checks of the phone UI (Firebase replaced by a stub; no real accounts or data).
//   - Edit Workout: upload a photo (cropped to a 256px square JPEG, saved as its own document, card shows it),
//     paste a link instead, reject a non-image file, remove the picture (its document is deleted)
//   - Delete a workout from its edit sheet
//   - Tab bar switches screens and the header title; profile shows the email
//   - Tapping outside a dialog closes it; arrow keys don't switch tabs while a dialog is open
//   - Dialogs sit in the middle of the screen (same gap above and below), not at the bottom
//   - No sideways scrolling and 16px+ text fields (no iOS zoom) at 320, 375, 390 and 430 px wide
// Run: node test/ui-test.js   (needs Google Chrome and playwright-core; set PLAYWRIGHT_CORE if needed)
const path = require('path');
const zlib = require('zlib');
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PAGE = 'file://' + path.join(__dirname, '..', 'index.html');

// A 300x200 PNG: left half red, right half blue (so a centered square crop is purple-free and checkable).
function makePng(w, h) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o = y * (w * 3 + 1) + 1 + x * 3; if (x < w / 2) raw[o] = 230; else raw[o + 2] = 230; }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const STUB = `
(() => {
  const ds = (x) => x.getFullYear() + '-' + String(x.getMonth() + 1).padStart(2, '0') + '-' + String(x.getDate()).padStart(2, '0');
  const today = ds(new Date());
  const progress = {
    weightByDate: { [today]: 176 }, basalByDate: { [today]: 1820 }, activityByDate: {}, foodDataByDate: {},
    weightLiftedByDate: { [today]: { a: { workoutName: 'Bench Press', weight: 60, reps: 10, timestamp: today + 'T10:00:00Z' } } },
    workoutTypes: { 'Bench Press': { name: 'Bench Press', icon: '🏋️', lastEntry: { weight: 60, reps: 10, date: today } },
                    'Squat': { name: 'Squat', icon: '🏋️' } },
    customFoods: { 'Chicken Salad': { name: 'Chicken Salad', calories: 450, icon: '🥗', imageUrl: null } },
  };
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
  const open = async (width) => {
    const ctx = await browser.newContext({ viewport: { width, height: 844 }, isMobile: true, hasTouch: true });
    const page = await ctx.newPage();
    page.__errors = [];
    page.on('pageerror', (e) => page.__errors.push(e.message + ' @ ' + (e.stack || '').split('\n').slice(1, 3).join(' | ').replace(/file:\/\/[^ ]*index.html/g, 'index.html')));
    page.on('dialog', (d) => d.accept());
    await page.route(/gstatic\.com\/firebasejs\//, (r) => r.fulfill({ contentType: 'text/javascript', body: /firebase-app-compat\.js/.test(r.request().url()) ? STUB : '' }));
    await page.goto(PAGE, { waitUntil: 'load' });
    await page.waitForFunction(() => typeof workoutTypes !== 'undefined' && workoutTypes['Bench Press'] && document.querySelector('#mobileWorkoutMenu .menu-tile'), null, { timeout: 15000 });
    return { ctx, page };
  };
  const save = async (page) => { await page.click('#mobileAddWorkoutSubmit'); await page.waitForFunction(() => document.getElementById('mobileAddWorkoutModal').classList.contains('hidden'), null, { timeout: 4000 }); };
  try {
    const { ctx, page } = await open(390);

    // ---- upload a photo on Edit Workout ----
    await page.evaluate(() => showMobileAddWorkoutModal('Bench Press'));
    check('edit sheet offers Upload photo and a link field', await page.isVisible('#mobileAddWorkoutModal label.upload-btn') && await page.isVisible('#mobileWorkoutImageUrl'));
    check('edit sheet shows Delete workout', await page.isVisible('#mobileDeleteWorkoutBtn'));
    await page.setInputFiles('#mobileWorkoutImageFile', { name: 'bench.png', mimeType: 'image/png', buffer: makePng(300, 200) });
    await page.waitForFunction(() => document.querySelector('#mobileWorkoutImagePreview img'), null, { timeout: 5000 });
    const preview = await page.evaluate(async () => {
      const img = document.querySelector('#mobileWorkoutImagePreview img');
      const probe = new Image(); probe.src = img.src; await probe.decode();
      return { isJpeg: img.src.startsWith('data:image/jpeg'), w: probe.naturalWidth, h: probe.naturalHeight, bytes: img.src.length,
               removeShown: !document.getElementById('mobileWorkoutImageRemove').classList.contains('hidden') };
    });
    check('photo is cropped to a 256px square JPEG', preview.isJpeg && preview.w === 256 && preview.h === 256 && preview.bytes < 60000, preview);
    check('Remove appears once a photo is chosen', preview.removeShown);
    await save(page);
    let state = await page.evaluate(() => ({ ref: workoutTypes['Bench Press'].imageUrl, saved: window.__db.progress && window.__db.progress.workoutTypes['Bench Press'].imageUrl,
      images: Object.keys(window.__db.images), progressSize: JSON.stringify(window.__db.progress || {}).length,
      tileImg: (document.querySelector('#mobileWorkoutMenu .menu-tile img') || {}).src || '' }));
    const id = state.ref && state.ref.slice(4);
    check('saved workout points at the photo (img:<id>)', /^img:img_/.test(state.ref || '') && state.saved === state.ref, state);
    check('photo saved as its own document, not inside the progress data', state.images.includes(id) && state.progressSize < 5000, { images: state.images, progressSize: state.progressSize });
    check('workout card shows the photo', state.tileImg.startsWith('data:image/jpeg'));

    // reopen: the picker remembers the upload
    await page.evaluate(() => showMobileAddWorkoutModal('Bench Press'));
    check('reopening shows the uploaded photo', await page.evaluate(() => !!document.querySelector('#mobileWorkoutImagePreview img') && !document.getElementById('mobileWorkoutImageUrl').value));

    // a non-image file is refused with a message
    await page.setInputFiles('#mobileWorkoutImageFile', { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') });
    await page.waitForTimeout(300);
    const note = await page.textContent('#mobileWorkoutImageNote');
    check('a non-image file shows an error and keeps the photo', /JPG or PNG/.test(note) && await page.evaluate(() => imageFieldValue('mobileWorkoutImageUrl').startsWith('img:')), note);

    // pasting a link replaces the upload; the old photo document is deleted on save
    await page.fill('#mobileWorkoutImageUrl', 'https://example.com/bench.jpg');
    await save(page);
    state = await page.evaluate(() => ({ ref: workoutTypes['Bench Press'].imageUrl, images: Object.keys(window.__db.images), deleted: window.__db.deleted,
      tileImg: (document.querySelector('#mobileWorkoutMenu .menu-tile img') || {}).getAttribute?.('src') }));
    check('a pasted link replaces the photo', state.ref === 'https://example.com/bench.jpg' && state.tileImg === 'https://example.com/bench.jpg', state);
    check('the replaced photo document is deleted', state.deleted.includes(id) && !state.images.includes(id), state);

    // Remove clears the picture
    await page.evaluate(() => showMobileAddWorkoutModal('Bench Press'));
    await page.click('#mobileWorkoutImageRemove');
    await save(page);
    check('Remove clears the picture', await page.evaluate(() => !workoutTypes['Bench Press'].imageUrl && !document.querySelector('#mobileWorkoutMenu .menu-tile img')));

    // a sheet reopened right after saving must not be closed by the save's delayed close
    await page.evaluate(() => showMobileAddWorkoutModal('Bench Press'));
    await page.click('#mobileAddWorkoutSubmit');
    await page.waitForTimeout(150);
    await page.evaluate(() => showMobileAddWorkoutModal('Bench Press'));
    await page.waitForTimeout(1500);
    check('reopening right after Save keeps the sheet open', await page.evaluate(() => !document.getElementById('mobileAddWorkoutModal').classList.contains('hidden')));
    await page.click('#mobileCancelAddWorkout');

    // custom food picker uploads too
    await page.evaluate(() => showMobileCustomFoodModal());
    await page.fill('#mobileCustomFoodName', 'Oatmeal');
    await page.fill('#mobileCustomFoodCalories', '300');
    await page.setInputFiles('#mobileCustomFoodImageFile', { name: 'oats.png', mimeType: 'image/png', buffer: makePng(120, 120) });
    await page.waitForFunction(() => document.querySelector('#mobileCustomFoodImagePreview img'), null, { timeout: 5000 });
    await page.click('#mobileCustomFoodCalc');
    await page.waitForTimeout(400);
    state = await page.evaluate(() => ({ ref: customFoods['Oatmeal'] && customFoods['Oatmeal'].imageUrl, images: Object.keys(window.__db.images) }));
    check('a food can get an uploaded photo too', /^img:/.test(state.ref || '') && state.images.includes(state.ref.slice(4)), state);
    await page.waitForTimeout(1300); // the add-food sheet closes itself

    // ---- calories, not kcal (US food labels) ----
    const html = require('fs').readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
    const kcalWords = html.match(/(?<![A-Za-z_])kcal(?![A-Za-z_])/gi) || [];
    check('the app never says "kcal" (it says calories)', kcalWords.length === 0, kcalWords.length);
    await page.evaluate(() => { showMobileFoodMenu(); });
    const tileMeta = await page.textContent('#mobileFoodModal .tile-meta');
    await page.evaluate(() => { hideMobileFoodMenu(); showMobileLogFoodModal(customFoods['Chicken Salad']); });
    const logTotal = await page.textContent('#logFoodCalcDisplay');
    check('food shows "450 calories / serving" and "Total: 450 calories"', tileMeta.trim() === '450 calories / serving' && /^Total: 450 calories/.test(logTotal), [tileMeta, logTotal]);
    await page.click('#closeLogFood');

    // ---- delete from the edit sheet ----
    await page.evaluate(() => showMobileAddWorkoutModal('Squat'));
    await page.click('#mobileDeleteWorkoutBtn');
    await page.waitForTimeout(200);
    check('Delete workout removes it and closes the sheet', await page.evaluate(() => !workoutTypes['Squat'] && document.getElementById('mobileAddWorkoutModal').classList.contains('hidden')));

    // ---- tabs, sheets, keys ----
    await page.click('.mobile-indicator:nth-child(2)');
    await page.waitForTimeout(400);
    check('Nutrition tab shows its screen and title', await page.evaluate(() => document.getElementById('mobile-slide-2').classList.contains('active') && document.getElementById('mobileTitle').textContent === 'Nutrition'));
    await page.click('.mobile-indicator:nth-child(3)');
    await page.waitForTimeout(400);
    check('Profile tab shows the email', (await page.textContent('#profileEmail')) === 'tester@example.com');
    await page.click('.mobile-indicator:nth-child(1)');
    await page.waitForTimeout(400);
    await page.click('#mobileShowFoods').catch(() => {});
    await page.evaluate(() => showMobileFoodMenu());
    await page.waitForTimeout(300);
    await page.mouse.click(6, 6); // the dimmed margin around the dialog
    await page.waitForTimeout(200);
    check('tapping outside a sheet closes it', await page.evaluate(() => document.getElementById('mobileFoodModal').classList.contains('hidden')));
    await page.evaluate(() => showAddCaloriesModal());
    await page.focus('#caloriesAmount');
    await page.keyboard.press('ArrowRight');
    check('arrow keys do not switch tabs while typing in a sheet', await page.evaluate(() => document.getElementById('mobile-slide-1').classList.contains('active')));
    await page.keyboard.press('Escape');
    check('Escape closes the sheet', await page.evaluate(() => document.getElementById('addCaloriesModal').classList.contains('hidden')));
    check('no page errors', page.__errors.length === 0, page.__errors);
    await ctx.close();

    // ---- phone widths ----
    for (const width of [320, 375, 390, 430]) {
      const { ctx: c2, page: p2 } = await open(width);
      await p2.addStyleTag({ content: '*,*::before,*::after{transition:none !important;animation:none !important}' });
      const res = await p2.evaluate(() => {
        const out = { overflow: [], smallInputs: [], smallTargets: [], offCenter: [] };
        const docW = document.documentElement.clientWidth;
        const scan = () => {
          document.querySelectorAll('.mobile-slide.active *, .modal-overlay:not(.hidden) .modal *').forEach(el => {
            const r = el.getBoundingClientRect();
            if (r.width && (r.right > docW + 1 || r.left < -1) && !el.closest('canvas')) out.overflow.push((el.id || el.className || el.tagName) + ':' + Math.round(r.left) + '-' + Math.round(r.right));
          });
          document.querySelectorAll('.modal-overlay:not(.hidden) input:not([type=file]), .modal-overlay:not(.hidden) select').forEach(el => {
            if (el.offsetParent && parseFloat(getComputedStyle(el).fontSize) < 16) out.smallInputs.push(el.id);
          });
          document.querySelectorAll('.mobile-slide.active button, .mobile-indicator, .modal-overlay:not(.hidden) button, .modal-overlay:not(.hidden) .upload-btn').forEach(el => {
            const r = el.getBoundingClientRect();
            if (el.offsetParent && r.height && r.height < 40) out.smallTargets.push((el.id || el.className) + ':' + Math.round(r.height));
          });
        };
        scan();
        for (const show of [() => showMobileAddWorkoutModal('Bench Press'), () => showMobileWorkoutEntryModal('Bench Press'), () => showMobileTreadmillModal(), () => showMobileFoodMenu(), () => showAddCaloriesModal(), () => showCardioEditModal('elliptical'), () => showSettings()]) {
          document.querySelectorAll('.modal-overlay').forEach(m => m.classList.add('hidden'));
          show(); scan();
          const m = document.querySelector('.modal-overlay:not(.hidden) .modal');
          if (m) { const r = m.getBoundingClientRect(), above = r.top, below = innerHeight - r.bottom;
            if (Math.abs(above - below) > 2 || above < 15) out.offCenter.push(m.parentElement.id + ':' + Math.round(above) + '/' + Math.round(below)); }
        }
        document.querySelectorAll('.modal-overlay').forEach(m => m.classList.add('hidden'));
        for (const i of [1, 2]) { showSlide(i); scan(); }
        showSlide(0);
        out.pageScrollsSideways = document.documentElement.scrollWidth > docW + 1;
        return out;
      });
      check(`${width}px: nothing spills off the side`, res.overflow.length === 0 && !res.pageScrollsSideways, res.overflow.slice(0, 6));
      check(`${width}px: dialogs are centered vertically`, res.offCenter.length === 0, res.offCenter);
      check(`${width}px: text fields are 16px+ (no iOS zoom)`, res.smallInputs.length === 0, res.smallInputs);
      check(`${width}px: buttons are at least 40px tall`, res.smallTargets.length === 0, [...new Set(res.smallTargets)].slice(0, 8));
      await c2.close();
    }
  } finally {
    await browser.close();
  }
  console.log(fails.length ? `${fails.length} failed` : 'all passed');
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
